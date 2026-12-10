import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { redact } from "@/lib/redact";
import { logger } from "@/lib/logger";
import { arafClient } from "./index";
import type { ArafStatus } from "./types";

/**
 * Apply a verified ARAF webhook. Approval/offer events only move the financing state; the order is
 * confirmed solely by a `settled` event carrying a settlement reference and an amount that matches the
 * order total (enforced in araf_apply_status → confirm_payment).
 */
export async function handleArafWebhook(rawBody: string, headers: Headers) {
  const db = createAdminClient();
  let event;
  try {
    event = await arafClient().verifyWebhook(rawBody, headers);
  } catch (e) {
    logger.warn("araf.webhook_rejected", { error: (e as Error).message });
    return { status: 401 as const };
  }
  const { data: session } = await db
    .from("araf_checkout_sessions")
    .select("id, status, payment_id, payments(reference)")
    .eq("external_session_id", event.externalSessionId)
    .maybeSingle();
  const reference = (session?.payments as unknown as { reference: string } | null)?.reference ?? null;

  const { error: dupErr } = await db.from("payment_events").insert({
    provider: "araf",
    event_id: event.eventId,
    event_type: event.status,
    reference,
    signature_valid: true,
    payload_redacted: redact(event),
  });
  if (dupErr) {
    if (dupErr.code === "23505") return { status: 200 as const, duplicate: true };
    throw dupErr;
  }
  if (!session) {
    await db.from("payment_events").update({ process_status: "ignored", error: "unknown session" }).eq("provider", "araf").eq("event_id", event.eventId);
    return { status: 200 as const };
  }
  // Pay with ARAF reports where the application IS, which can be several steps ahead of what this shop
  // last saw (e.g. straight to approved). Walk the allowed path so every step is recorded and checked.
  const path = transitionPath(session.status as ArafStatus, event.status);
  let error: { message: string } | null = path ? null : { message: `ARAF_INVALID_TRANSITION: ${session.status} -> ${event.status}` };
  for (const to of path ?? []) {
    const res = await db.rpc("araf_apply_status", {
      p_session_id: session.id,
      p_to: to,
      p_source: "webhook",
      p_data:
        to === "settled"
          ? {
              settlement_reference: event.settlement?.reference,
              settlement_amount_minor: event.settlement?.amountMinor,
              currency: event.settlement?.currency,
            }
          : { offer_summary: event.offerSummary ? redact(event.offerSummary) : undefined },
    });
    if (res.error) {
      error = res.error;
      break;
    }
  }
  await db
    .from("payment_events")
    .update({ process_status: error ? "failed" : "processed", error: error?.message ?? null, processed_at: new Date().toISOString() })
    .eq("provider", "araf")
    .eq("event_id", event.eventId);
  if (error) {
    // Invalid transitions are permanent errors: acknowledge so the sender does not retry forever.
    const permanent = /ARAF_INVALID_TRANSITION|ARAF_SETTLEMENT_DETAILS_REQUIRED/.test(error.message);
    logger.error("araf.apply_failed", { error: error.message });
    return { status: permanent ? (200 as const) : (500 as const) };
  }
  return { status: 200 as const };
}

/** Mirrors public.araf_transition_allowed (supabase/migrations/…_commerce_functions.sql). */
const NEXT: Record<ArafStatus, ArafStatus[]> = {
  initiated: ["application_pending", "application_in_progress", "cancelled", "expired", "failed"],
  application_pending: ["application_in_progress", "under_review", "declined", "cancelled", "expired"],
  application_in_progress: ["under_review", "offer_available", "declined", "cancelled", "expired"],
  under_review: ["offer_available", "declined", "expired", "cancelled"],
  offer_available: ["offer_accepted", "declined", "expired", "cancelled"],
  offer_accepted: ["settlement_pending", "settled", "failed", "cancelled"],
  settlement_pending: ["settled", "failed", "expired"],
  settled: ["reversed"],
  declined: [],
  failed: [],
  expired: [],
  cancelled: [],
  reversed: [],
};

/** Shortest allowed path from → to (excluding `from`); [] when already there, null when unreachable. */
export function transitionPath(from: ArafStatus, to: ArafStatus): ArafStatus[] | null {
  if (from === to) return [];
  const prev = new Map<ArafStatus, ArafStatus>();
  const queue: ArafStatus[] = [from];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const nxt of NEXT[cur] ?? []) {
      if (prev.has(nxt) || nxt === from) continue;
      prev.set(nxt, cur);
      if (nxt === to) {
        const out: ArafStatus[] = [to];
        let p = cur;
        while (p !== from) {
          out.unshift(p);
          p = prev.get(p)!;
        }
        return out;
      }
      queue.push(nxt);
    }
  }
  return null;
}
