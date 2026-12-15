"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { assertPermission } from "@/lib/auth";
import { processApprovedRefund } from "@/lib/payments/service";
import { parseMajorToMinor } from "@/lib/money";
import { logger } from "@/lib/logger";

export type AdminState = { ok: boolean; message: string } | null;
const uuid = z.string().uuid();

function fail(error: { message: string } | null, fallback: string): AdminState {
  if (!error) return null;
  const m = error.message;
  if (/FORBIDDEN|permission|42501/i.test(m)) return { ok: false, message: "You don't have permission for that." };
  if (m.includes("INVALID_TRANSITION")) return { ok: false, message: "That status change isn't allowed from the current status." };
  if (m.includes("ARAF_RELEASE_NOT_AUTHORIZED")) return { ok: false, message: "Pay with ARAF has not yet authorised release of these goods." };
  if (m.includes("NOT_PAID") || m.includes("ORDER_NOT_PAID")) return { ok: false, message: "The order must be paid first." };
  if (m.includes("REFUND_EXCEEDS")) return { ok: false, message: "Refund exceeds the refundable amount." };
  if (m.includes("DUAL_CONTROL")) return { ok: false, message: "A different staff member must approve this refund." };
  return { ok: false, message: `${fallback} (${m.split("\n")[0].slice(0, 120)})` };
}

export async function updateFulfilmentAction(orderId: string, to: string, note?: string): Promise<AdminState> {
  await assertPermission("orders.write");
  const sb = await createClient();
  const { error } = await sb.rpc("update_fulfilment_status", { p_order_id: orderId, p_to: to, p_note: note ?? null });
  revalidatePath(`/admin/orders`);
  return fail(error, "Couldn't update status") ?? { ok: true, message: "Status updated." };
}

export async function cancelOrderAction(orderId: string, _: AdminState, form: FormData): Promise<AdminState> {
  await assertPermission("orders.cancel");
  const reason = z.string().trim().min(3).max(300).safeParse(form.get("reason"));
  if (!reason.success) return { ok: false, message: "Give a reason for cancelling." };
  const sb = await createClient();
  const { error } = await sb.rpc("cancel_order", { p_order_id: orderId, p_reason: reason.data });
  revalidatePath(`/admin/orders`);
  return fail(error, "Couldn't cancel") ?? { ok: true, message: "Order cancelled and stock released." };
}

export async function addOrderNoteAction(orderId: string, _: AdminState, form: FormData): Promise<AdminState> {
  const viewer = await assertPermission("orders.write");
  const body = z.string().trim().min(1).max(2000).safeParse(form.get("body"));
  if (!body.success) return { ok: false, message: "Note is empty." };
  const sb = await createClient();
  const { error } = await sb.from("order_notes").insert({ order_id: orderId, author_id: viewer.id, body: body.data });
  revalidatePath(`/admin/orders`);
  return fail(error, "Couldn't add note") ?? { ok: true, message: "Note added." };
}

export async function clearAttentionAction(orderId: string): Promise<AdminState> {
  await assertPermission("orders.write");
  const { createAdminClient } = await import("@/lib/supabase/admin");
  await createAdminClient().from("orders").update({ requires_attention: false, attention_reason: null }).eq("id", orderId);
  revalidatePath(`/admin/orders`);
  return { ok: true, message: "Marked as handled." };
}

export async function requestRefundAction(orderId: string, _: AdminState, form: FormData): Promise<AdminState> {
  await assertPermission("refunds.request");
  const amount = parseMajorToMinor(String(form.get("amount") ?? ""));
  const reason = String(form.get("reason") ?? "").trim();
  const method = form.get("method") === "manual_transfer" ? "manual_transfer" : "provider";
  if (!amount || amount <= 0) return { ok: false, message: "Enter a valid amount." };
  if (reason.length < 3) return { ok: false, message: "Give a reason." };
  const sb = await createClient();
  const { error } = await sb.rpc("request_refund", { p_order_id: orderId, p_amount_minor: amount, p_reason: reason, p_method: method });
  revalidatePath(`/admin/orders`);
  return fail(error, "Couldn't request refund") ?? { ok: true, message: "Refund requested — awaiting approval." };
}

export async function approveRefundAction(refundId: string): Promise<AdminState> {
  await assertPermission("refunds.approve");
  const sb = await createClient();
  const { data, error } = await sb.rpc("approve_refund", { p_refund_id: refundId });
  if (error) return fail(error, "Couldn't approve");
  const refund = data as { method: string };
  if (refund.method === "provider") {
    try {
      await processApprovedRefund(refundId);
    } catch (e) {
      logger.error("refund.process_failed", { refundId, error: (e as Error).message });
      revalidatePath(`/admin/orders`);
      return { ok: false, message: "Approved, but the provider refund failed. It's marked for follow-up." };
    }
  }
  revalidatePath(`/admin/orders`);
  return { ok: true, message: refund.method === "provider" ? "Refund approved and sent to the provider." : "Approved. Record the bank transfer reference once paid." };
}

export async function rejectRefundAction(refundId: string, _: AdminState, form: FormData): Promise<AdminState> {
  await assertPermission("refunds.approve");
  const sb = await createClient();
  const { error } = await sb.rpc("reject_refund", { p_refund_id: refundId, p_reason: String(form.get("reason") ?? "Rejected") });
  revalidatePath(`/admin/orders`);
  return fail(error, "Couldn't reject") ?? { ok: true, message: "Refund rejected." };
}

export async function completeManualRefundAction(refundId: string, _: AdminState, form: FormData): Promise<AdminState> {
  await assertPermission("refunds.approve");
  const ref = String(form.get("reference") ?? "").trim();
  if (ref.length < 4) return { ok: false, message: "Enter the bank transfer reference." };
  try {
    await processApprovedRefund(refundId, ref);
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
  revalidatePath(`/admin/orders`);
  return { ok: true, message: "Manual refund recorded." };
}

export async function assignCourierAction(deliveryId: string, _: AdminState, form: FormData): Promise<AdminState> {
  await assertPermission("delivery.manage");
  const courier = uuid.safeParse(form.get("courier_id"));
  if (!courier.success) return { ok: false, message: "Choose a courier." };
  const sb = await createClient();
  const { error } = await sb.rpc("assign_delivery", { p_delivery_id: deliveryId, p_courier_id: courier.data });
  revalidatePath(`/admin/delivery`);
  revalidatePath(`/admin/orders`);
  return fail(error, "Couldn't assign") ?? { ok: true, message: "Courier assigned." };
}
