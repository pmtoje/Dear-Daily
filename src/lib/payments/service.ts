import "server-only";
import { randomBytes } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { env, siteUrl } from "@/lib/env";
import { redact } from "@/lib/redact";
import { logger } from "@/lib/logger";
import { paystack } from "./paystack";
import { flutterwave } from "./flutterwave";
import { bankTransfer } from "./bank-transfer";
import { arafClient, arafAvailable, ArafUnavailableError } from "./araf";
import {
  PaymentProviderError,
  type InitializeResult,
  type OrderForPayment,
  type PaymentAdapter,
  type PaymentRecord,
  type ProviderId,
} from "./types";

const adapters: Record<Exclude<ProviderId, "araf">, PaymentAdapter> = { paystack, flutterwave, bank_transfer: bankTransfer };

export function adapterFor(provider: ProviderId): PaymentAdapter | null {
  return provider === "araf" ? null : adapters[provider];
}

export function providerReady(provider: ProviderId): boolean {
  if (provider === "araf") return arafAvailable();
  return adapters[provider]?.isConfigured() ?? false;
}

function newReference(orderNumber: string) {
  return `${orderNumber}-${randomBytes(5).toString("hex")}`.toUpperCase();
}

async function logAttempt(row: {
  payment_id: string | null; order_id: string; provider: string; operation: string; status: string; http_status?: number; response?: unknown;
}) {
  await createAdminClient().from("payment_attempts").insert({
    payment_id: row.payment_id,
    order_id: row.order_id,
    provider: row.provider,
    operation: row.operation,
    status: row.status,
    http_status: row.http_status ?? null,
    response_redacted: row.response === undefined ? null : redact(row.response),
    idempotency_key: `${row.operation}:${row.payment_id ?? row.order_id}:${randomBytes(6).toString("hex")}`,
  });
}

export type StartPaymentResult =
  | { kind: "redirect"; url: string; reference: string }
  | { kind: "instructions"; reference: string }
  | { kind: "error"; message: string };

/**
 * Start (or restart) a payment for an unpaid order. Each attempt gets a fresh reference; the order's
 * total is authoritative (amount comes from the database, never the browser).
 */
export async function startPayment(orderId: string, provider: ProviderId): Promise<StartPaymentResult> {
  const db = createAdminClient();
  const environment = env().PAYMENT_ENVIRONMENT;
  if (!providerReady(provider)) return { kind: "error", message: "This payment method is not available right now." };

  const { data: order } = await db
    .from("orders")
    .select("id, order_number, email, phone, full_name, total_minor, currency, tracking_token, payment_status, fulfilment_status, environment")
    .eq("id", orderId)
    .single();
  if (!order) return { kind: "error", message: "Order not found." };
  if (order.environment !== environment) return { kind: "error", message: "This order belongs to a different payment environment." };

  // Reuse an active hosted ARAF session on repeat clicks instead of creating a second application.
  if (provider === "araf" && order.payment_status === "pending") {
    const { data: existingSession, error: sessionLookupError } = await db
      .from("araf_checkout_sessions")
      .select("checkout_url, expires_at, payments!inner(reference, status)")
      .eq("order_id", orderId)
      .in("status", ["initiated", "application_pending", "application_in_progress", "under_review", "offer_available", "offer_accepted", "settlement_pending"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (sessionLookupError) return { kind: "error", message: "We couldn't check your existing Pay with ARAF session. Please try again." };
    const relatedPayment = Array.isArray(existingSession?.payments) ? existingSession.payments[0] : existingSession?.payments;
    const stillValid = existingSession?.checkout_url
      && (!existingSession.expires_at || new Date(existingSession.expires_at).getTime() > Date.now())
      && relatedPayment?.status === "pending";
    if (stillValid) {
      return { kind: "redirect", url: existingSession.checkout_url!, reference: relatedPayment.reference };
    }
  }

  // Re-use a pending bank transfer rather than creating duplicates.
  if (provider === "bank_transfer") {
    const { data: existing } = await db
      .from("payments")
      .select("reference")
      .eq("order_id", orderId)
      .eq("provider", "bank_transfer")
      .in("status", ["initiated", "pending"])
      .maybeSingle();
    if (existing) return { kind: "instructions", reference: existing.reference };
  }

  const reference = newReference(order.order_number);
  const { data: payment, error } = await db.rpc("create_payment", {
    p_order_id: orderId,
    p_provider: provider,
    p_reference: reference,
    p_environment: environment,
  });
  if (error) {
    const msg = error.message.includes("ORDER_ALREADY_PAID")
      ? "This order has already been paid."
      : error.message.includes("ORDER_EXPIRED") || error.message.includes("ORDER_NOT_PAYABLE")
        ? "This order can no longer be paid. Please place a new order."
        : "We couldn't start your payment. Please try again.";
    return { kind: "error", message: msg };
  }
  const pay = payment as PaymentRecord;
  const returnUrl = `${siteUrl()}/checkout/confirmation?order=${encodeURIComponent(order.order_number)}&t=${order.tracking_token}&ref=${encodeURIComponent(reference)}`;

  try {
    let result: InitializeResult;
    if (provider === "araf") {
      result = await startArafSession(order as OrderForPayment, pay, returnUrl);
    } else {
      result = await adapters[provider].initialize({ order: order as OrderForPayment, payment: pay, returnUrl });
    }
    await logAttempt({ payment_id: pay.id, order_id: orderId, provider, operation: "initialize", status: "ok" });
    return result.kind === "redirect" ? { kind: "redirect", url: result.url, reference } : { kind: "instructions", reference };
  } catch (e) {
    logger.error("payment.initialize_failed", { provider, order: order.order_number, error: (e as Error).message });
    await logAttempt({
      payment_id: pay.id,
      order_id: orderId,
      provider,
      operation: "initialize",
      status: "error",
      http_status: e instanceof PaymentProviderError ? e.httpStatus : undefined,
      response: { message: (e as Error).message },
    });
    await db.rpc("fail_payment", { p_reference: reference, p_reason: "Initialisation failed", p_status: "abandoned" });
    return {
      kind: "error",
      message: e instanceof ArafUnavailableError ? "Pay with ARAF is not available right now." : "We couldn't reach the payment provider. Please try again.",
    };
  }
}

async function startArafSession(order: OrderForPayment, payment: PaymentRecord, returnUrl: string): Promise<InitializeResult> {
  const db = createAdminClient();
  const client = arafClient();

  // Pay with ARAF validates the vendor and each category against the partner's approved catalogue.
  const { data: rows, error: itemError } = await db
    .from("order_items")
    .select("product_id, product_name, variant_name, sku, quantity, unit_price_minor, line_total_minor, category_id")
    .eq("order_id", order.id);
  if (itemError || !rows?.length) throw new ArafUnavailableError("Unable to verify the order items for Pay with ARAF.");

  const productIds = [...new Set(rows.map((row) => row.product_id).filter((id): id is string => Boolean(id)))];
  const categoryIds = [...new Set(rows.map((row) => row.category_id).filter((id): id is string => Boolean(id)))];
  if (rows.some((row) => !row.product_id || !row.category_id) || !productIds.length || !categoryIds.length) {
    throw new ArafUnavailableError("Every Pay with ARAF item must have an active product category.");
  }

  const [{ data: products, error: productError }, { data: categories, error: categoryError }] = await Promise.all([
    db.from("products").select("id, araf_eligible, category_id").in("id", productIds),
    db.from("categories").select("id, slug, is_active").in("id", categoryIds),
  ]);
  if (productError || categoryError) throw new ArafUnavailableError("Unable to verify Pay with ARAF product eligibility.");
  const productMap = new Map((products ?? []).map((p) => [p.id, p]));
  const categoryMap = new Map((categories ?? []).map((c) => [c.id, c]));
  const items = rows.map((row) => {
    const product = productMap.get(row.product_id);
    const category = categoryMap.get(row.category_id);
    if (!product?.araf_eligible || !category?.is_active || product.category_id !== row.category_id) {
      throw new ArafUnavailableError(`The product "${row.product_name}" is not eligible for Pay with ARAF.`);
    }
    return {
      sku: row.sku,
      name: `${row.product_name} ${row.variant_name}`,
      category: category.slug,
      quantity: Number(row.quantity),
      unitPriceMinor: Number(row.unit_price_minor),
    };
  });

  // The gateway accepts positive integer-kobo item lines only. Do not disguise adjustments as goods.
  if (items.some((item) => !Number.isSafeInteger(item.unitPriceMinor) || item.unitPriceMinor <= 0
    || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000)) {
    throw new ArafUnavailableError("The order contains an item price or quantity that Pay with ARAF cannot accept.");
  }
  const itemTotal = items.reduce((sum, item) => sum + item.unitPriceMinor * item.quantity, 0);
  if (payment.currency !== "NGN") throw new ArafUnavailableError("Pay with ARAF checkout currently supports NGN orders only.");
  if (!Number.isSafeInteger(itemTotal) || itemTotal !== payment.amount_minor) {
    throw new ArafUnavailableError("This order includes a discount, delivery fee or tax adjustment that cannot yet be represented safely in Pay with ARAF. Choose another payment method.");
  }

  const { data: session, error } = await db
    .from("araf_checkout_sessions")
    .insert({ order_id: order.id, payment_id: payment.id, environment: client.environment })
    .select("id")
    .single();
  if (error) throw error;

  const vendorReference = env().ARAF_VENDOR_REFERENCE ?? (env().ARAF_MODE === "simulator" ? "simulator" : undefined);
  if (!vendorReference) throw new ArafUnavailableError("ARAF_VENDOR_REFERENCE is not configured.");

  const created = await client.createSession({
    sessionId: session.id,
    paymentReference: payment.reference,
    orderNumber: order.order_number,
    amountMinor: payment.amount_minor,
    currency: payment.currency,
    vendorReference,
    customer: { name: order.full_name, email: order.email, phone: order.phone },
    items,
    returnUrl,
    cancelUrl: `${siteUrl()}/checkout/payment?order=${encodeURIComponent(order.order_number)}&t=${order.tracking_token}`,
  });
  const { error: sessionUpdateError } = await db
    .from("araf_checkout_sessions")
    .update({ external_session_id: created.externalSessionId, external_application_reference: created.applicationReference ?? null, checkout_url: created.checkoutUrl, expires_at: created.expiresAt })
    .eq("id", session.id);
  if (sessionUpdateError) throw sessionUpdateError;
  const { error: statusUpdateError } = await db.rpc("araf_apply_status", {
    p_session_id: session.id,
    p_to: "application_pending",
    p_source: "system",
    p_data: { external_session_id: created.externalSessionId },
  });
  if (statusUpdateError) throw statusUpdateError;
  return { kind: "redirect", url: created.checkoutUrl };
}

export type VerifyOutcome = "confirmed" | "already_confirmed" | "failed" | "pending" | "amount_mismatch" | "duplicate_payment" | "not_found" | "error";

/** Verify a payment against the provider's API and apply the result transactionally. Safe to call repeatedly. */
export async function verifyAndApply(reference: string, source: "return" | "webhook" | "reconcile"): Promise<VerifyOutcome> {
  const db = createAdminClient();
  const { data: payment } = await db.from("payments").select("*").eq("reference", reference).maybeSingle();
  if (!payment) return "not_found";
  const pay = payment as PaymentRecord;
  if (pay.status === "success") return "already_confirmed";
  if (pay.environment !== env().PAYMENT_ENVIRONMENT) {
    logger.warn("payment.environment_mismatch", { reference });
    return "error";
  }
  if (pay.provider === "araf") {
    // ARAF orders are confirmed only by a verified settlement (webhook / status poll) — see araf service.
    return pay.status === "failed" ? "failed" : "pending";
  }
  const adapter = adapters[pay.provider as Exclude<ProviderId, "araf">];
  if (pay.provider === "bank_transfer") return "pending";
  try {
    const result = await adapter.verify(pay);
    await logAttempt({ payment_id: pay.id, order_id: pay.order_id, provider: pay.provider, operation: "verify", status: result.status, response: result.raw });
    if (result.status === "success") {
      if (result.amountMinor === null || !result.currency) return "error";
      const { data, error } = await db.rpc("confirm_payment", {
        p_reference: reference,
        p_amount_minor: result.amountMinor,
        p_currency: result.currency,
        p_provider_txn_id: result.providerTransactionId,
        p_channel: result.channel,
        p_source: source,
      });
      if (error) throw error;
      return (data as { status: VerifyOutcome }).status === "confirmed" ? "confirmed" : (data as { status: VerifyOutcome }).status;
    }
    if (result.status === "failed" || result.status === "abandoned" || result.status === "reversed") {
      await db.rpc("fail_payment", { p_reference: reference, p_reason: result.message ?? `Provider status: ${result.status}`, p_status: result.status === "abandoned" ? "abandoned" : result.status });
      return "failed";
    }
    if (result.status === "not_found") return "pending";
    await db.from("payments").update({ status: "pending" }).eq("id", pay.id).eq("status", "initiated");
    return "pending";
  } catch (e) {
    logger.error("payment.verify_failed", { reference, provider: pay.provider, error: (e as Error).message });
    return "error";
  }
}

/** Generic webhook handler: authenticate → deduplicate → re-verify via API → apply. */
export async function handleProviderWebhook(provider: "paystack" | "flutterwave", rawBody: string, headers: Headers) {
  const db = createAdminClient();
  const parsed = await adapters[provider].parseWebhook(rawBody, headers);
  if (!parsed.valid) {
    logger.warn("webhook.rejected", { provider, reason: parsed.reason });
    return { status: 401 as const };
  }
  const { error: dupErr } = await db.from("payment_events").insert({
    provider,
    event_id: parsed.eventId,
    event_type: parsed.eventType,
    reference: parsed.reference,
    signature_valid: true,
    payload_redacted: redact(parsed.payload),
  });
  if (dupErr) {
    if (dupErr.code === "23505") return { status: 200 as const, duplicate: true };
    throw dupErr;
  }
  let outcome: VerifyOutcome | "ignored" = "ignored";
  if (parsed.reference && /charge|payment|transfer/i.test(parsed.eventType)) {
    outcome = await verifyAndApply(parsed.reference, "webhook");
  }
  await db
    .from("payment_events")
    .update({ process_status: outcome === "error" ? "failed" : outcome === "ignored" ? "ignored" : "processed", processed_at: new Date().toISOString() })
    .eq("provider", provider)
    .eq("event_id", parsed.eventId);
  // Return 5xx on transient failure so the provider retries.
  return { status: outcome === "error" ? (500 as const) : (200 as const) };
}

/** Process an approved refund through the provider (or record a manual transfer) and settle it in the DB. */
export async function processApprovedRefund(refundId: string, manualReference?: string) {
  const db = createAdminClient();
  const { data: refund } = await db.from("refunds").select("*, payments(*)").eq("id", refundId).single();
  if (!refund || refund.status !== "approved") throw new Error("Refund is not approved");
  if (refund.method === "manual_transfer") {
    if (!manualReference) throw new Error("Bank transfer reference required");
    const { error } = await db.rpc("complete_refund", { p_refund_id: refundId, p_success: true, p_provider_refund_id: manualReference });
    if (error) throw error;
    return { ok: true };
  }
  const pay = refund.payments as PaymentRecord;
  const adapter = adapterFor(pay.provider);
  if (!adapter?.refund) throw new Error("This provider does not support refunds");
  await db.from("refunds").update({ status: "processing" }).eq("id", refundId);
  const res = await adapter.refund(pay, refund.amount_minor);
  await logAttempt({ payment_id: pay.id, order_id: pay.order_id, provider: pay.provider, operation: "refund", status: res.ok ? "ok" : "error", response: res });
  const { error } = await db.rpc("complete_refund", {
    p_refund_id: refundId,
    p_success: res.ok,
    p_provider_refund_id: res.providerRefundId ?? null,
    p_failure: res.error ?? null,
  });
  if (error) throw error;
  return res;
}
