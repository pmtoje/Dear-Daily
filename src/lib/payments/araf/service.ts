import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { redact } from "@/lib/redact";
import { logger } from "@/lib/logger";
import { arafClient } from "./index";
import { verifyReleaseAuthorization } from "./live-client";

/**
 * Apply a verified Pay with ARAF webhook.
 * Financing approval, vendor payment and goods release are separate lifecycle events.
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

  type SessionLookup = {
    id: string;
    order_id: string;
    payments: { reference: string } | { reference: string }[] | null;
  };
  let session: SessionLookup | null = null;
  let lookupError: { message: string } | null = null;
  if (event.externalSessionId) {
    const result = await db.from("araf_checkout_sessions")
      .select("id, order_id, payments(reference)")
      .eq("external_session_id", event.externalSessionId)
      .maybeSingle();
    session = result.data as unknown as SessionLookup | null;
    lookupError = result.error;
    if (lookupError) throw lookupError;
  }
  // Some lifecycle events omit checkout_session_id; the application reference is the exact fallback.
  if (!session && event.applicationReference) {
    const result = await db.from("araf_checkout_sessions")
      .select("id, order_id, payments(reference)")
      .eq("external_application_reference", event.applicationReference)
      .maybeSingle();
    session = result.data as unknown as SessionLookup | null;
    lookupError = result.error;
    if (lookupError) throw lookupError;
  }
  // Last-resort recovery for a session whose API response could not be persisted locally.
  if (!session && event.merchantOrderReference) {
    const result = await db.from("araf_checkout_sessions")
      .select("id, order_id, payments(reference), orders!inner(order_number)")
      .eq("orders.order_number", event.merchantOrderReference)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    session = result.data as unknown as SessionLookup | null;
    lookupError = result.error;
  } else if (!session && !event.externalSessionId && !event.applicationReference) {
    return { status: 200 as const };
  }
  if (lookupError) throw lookupError;
  const paymentRelation = session?.payments;
  const reference = Array.isArray(paymentRelation) ? paymentRelation[0]?.reference ?? null : paymentRelation?.reference ?? null;

  const versionQuery = reference
    ? await db.from("payment_events").select("resource_version")
        .eq("provider", "araf").eq("reference", reference)
        .not("resource_version", "is", null)
        .order("resource_version", { ascending: false }).limit(1).maybeSingle()
    : { data: null, error: null };
  if (versionQuery.error) throw versionQuery.error;
  const latestVersion = versionQuery.data;
  const stale = event.resourceVersion !== null && event.resourceVersion !== undefined
    && latestVersion?.resource_version !== null && latestVersion?.resource_version !== undefined
    && event.resourceVersion < latestVersion.resource_version;

  const { error: dupErr } = await db.from("payment_events").insert({
    provider: "araf",
    event_id: event.eventId,
    event_type: event.eventType ?? event.status ?? "unknown",
    reference,
    resource_version: event.resourceVersion ?? null,
    signature_valid: true,
    payload_redacted: redact(event),
  });
  if (dupErr) {
    if (dupErr.code !== "23505") throw dupErr;
    const { data: prior, error: priorError } = await db.from("payment_events")
      .select("process_status")
      .eq("provider", "araf")
      .eq("event_id", event.eventId)
      .single();
    if (priorError) throw priorError;
    if (prior.process_status === "processed" || prior.process_status === "ignored") {
      return { status: 200 as const, duplicate: true };
    }
    // A previous attempt may have failed transiently after recording the event.
    // Reprocess it instead of acknowledging it and losing the Bank's retry.
    const { error: retryUpdateError } = await db.from("payment_events")
      .update({ process_status: "received", error: null, processed_at: null })
      .eq("provider", "araf")
      .eq("event_id", event.eventId);
    if (retryUpdateError) throw retryUpdateError;
  }

  if (!session) {
    const { error: markUnknownError } = await db.from("payment_events").update({ process_status: "ignored", error: "unknown checkout session", processed_at: new Date().toISOString() })
      .eq("provider", "araf").eq("event_id", event.eventId);
    if (markUnknownError) throw markUnknownError;
    return { status: 200 as const };
  }

  if (stale) {
    const { error: markStaleError } = await db.from("payment_events").update({ process_status: "ignored", error: "stale resource_version", processed_at: new Date().toISOString() })
      .eq("provider", "araf").eq("event_id", event.eventId);
    if (markStaleError) throw markStaleError;
    return { status: 200 as const, stale: true };
  }

  // Release authorisation is verified against the API, never trusted from a webhook or redirect alone.
  if (event.eventType === "goods.release_authorized" || event.eventType === "goods.release_suspended") {
    if (!event.releaseReference || !event.merchantOrderReference) {
      const { error: markInvalidReleaseError } = await db.from("payment_events").update({ process_status: "ignored", error: "missing release reference or order reference", processed_at: new Date().toISOString() })
        .eq("provider", "araf").eq("event_id", event.eventId);
      if (markInvalidReleaseError) throw markInvalidReleaseError;
      return { status: 200 as const };
    }
    const { data: order, error: orderError } = await db.from("orders")
      .select("order_number, total_minor").eq("id", session.order_id).single();
    if (orderError || !order) throw orderError ?? new Error("ARAF order not found");
    const verified = await verifyReleaseAuthorization(event.releaseReference, order.order_number, Number(order.total_minor));
    const { error: releaseUpdateError } = await db.from("araf_checkout_sessions").update({
      release_reference: verified.reference,
      release_status: verified.status,
      release_authorized: verified.authorized,
      release_authorized_at: verified.authorized ? new Date().toISOString() : null,
    }).eq("id", session.id);
    if (releaseUpdateError) throw releaseUpdateError;
    const { error: markReleaseProcessedError } = await db.from("payment_events").update({ process_status: "processed", processed_at: new Date().toISOString() })
      .eq("provider", "araf").eq("event_id", event.eventId);
    if (markReleaseProcessedError) throw markReleaseProcessedError;
    return { status: 200 as const };
  }

  // Informational events (notably financing approval) cannot mark an order paid.
  if (!event.status) {
    const { error: markInfoProcessedError } = await db.from("payment_events").update({ process_status: "processed", processed_at: new Date().toISOString() })
      .eq("provider", "araf").eq("event_id", event.eventId);
    if (markInfoProcessedError) throw markInfoProcessedError;
    return { status: 200 as const };
  }

  const { error } = await db.rpc("araf_apply_status", {
    p_session_id: session.id,
    p_to: event.status,
    p_source: "webhook",
    p_data: {
      settlement_reference: event.settlement?.reference,
      settlement_amount_minor: event.settlement?.amountMinor,
      currency: event.settlement?.currency,
      offer_summary: event.offerSummary ? redact(event.offerSummary) : undefined,
      event_type: event.eventType,
      resource_version: event.resourceVersion,
    },
  });

  if (!error && event.status === "reversed") {
    const { error: revokeReleaseError } = await db.from("araf_checkout_sessions")
      .update({ release_authorized: false, release_status: "REVOKED", release_authorized_at: null })
      .eq("id", session.id);
    if (revokeReleaseError) throw revokeReleaseError;
  }

  const permanent = Boolean(error && /ARAF_INVALID_TRANSITION|ARAF_SETTLEMENT_DETAILS_REQUIRED/.test(error.message));
  const { error: markAppliedError } = await db.from("payment_events")
    .update({ process_status: error ? (permanent ? "ignored" : "failed") : "processed", error: error?.message ?? null, processed_at: new Date().toISOString() })
    .eq("provider", "araf").eq("event_id", event.eventId);
  if (markAppliedError) throw markAppliedError;

  if (error) {
    logger.error("araf.apply_failed", { error: error.message, eventType: event.eventType ?? event.status });
    return { status: permanent ? (200 as const) : (500 as const) };
  }
  return { status: 200 as const };
}
