import "server-only";
import { env } from "@/lib/env";
import { verifySignature } from "./signature";
import { ArafUnavailableError, type ArafClient, type ArafStatus, type ArafStatusResult } from "./types";

/**
 * LIVE client for the Pay with ARAF partner API (v1), as published in the Pay with ARAF developer portal
 * and used by its reference merchant (pmtoje/pay-with-ARAF, apps/altmall-demo/lib/araf.ts).
 *
 *   POST /api/v1/checkout/sessions      Bearer <secret key>, Idempotency-Key → { session_id, checkout_url, expires_at }
 *   GET  /api/v1/orders/{order_ref}     → order + current application (status, release, vendor payment)
 *   GET  /api/v1/releases/{release_ref} → release authorisation (the only proof that goods may be released)
 *   Webhooks: ARAF-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>, ARAF-Event-Id
 *
 * A webhook is only a trigger: the status and any settlement are always re-read from the API, and the
 * order is confirmed only when Pay with ARAF has authorised release of the goods (vendor paid).
 * Amounts are integer kobo on both sides.
 */

type ApiError = { error?: { code?: string; message?: string; details?: { errors?: string[] } } };

class ArafApiError extends ArafUnavailableError {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

function config() {
  const e = env();
  const baseUrl = (e.ARAF_BASE_URL ?? "").replace(/\/+$/, "");
  const secretKey = e.ARAF_CLIENT_SECRET ?? "";
  if (!baseUrl || !secretKey) throw new ArafUnavailableError("Pay with ARAF is not configured (ARAF_BASE_URL and ARAF_CLIENT_SECRET)");
  return {
    baseUrl,
    secretKey,
    vendorReference: e.ARAF_VENDOR_REFERENCE || "",
    category: e.ARAF_ITEM_CATEGORY || "",
    environment: secretKey.startsWith("sk_live_") ? ("production" as const) : ("sandbox" as const),
  };
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const c = config();
  let res: Response;
  try {
    res = await fetch(`${c.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${c.secretKey}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new ArafApiError(0, "NETWORK_ERROR", `Could not reach Pay with ARAF: ${(err as Error).message}`);
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON (e.g. a login page in front of the API) */
  }
  if (!res.ok || json === null) {
    const e = (json as ApiError | null)?.error;
    const detail = e?.details?.errors?.length ? ` (${e.details.errors.join(", ")})` : "";
    throw new ArafApiError(res.status, e?.code ?? `HTTP_${res.status}`, `Pay with ARAF ${method} ${path} failed: ${e?.code ?? res.status}${detail}`);
  }
  return json as T;
}

type SessionResponse = { session_id: string; checkout_url: string; expires_at: string | null };
type OrderResponse = {
  merchant_order_reference: string;
  status: string;
  application: null | {
    reference: string;
    status: string;
    checkout_session_id: string;
    release: { reference?: string; status?: string; authorized: boolean };
  };
};
type ReleaseResponse = { reference: string; status: string; release_authorized: boolean; authorized_amount: number; currency?: string; payment_status: string };

/** Pay with ARAF merchant statuses → this shop's financing states (araf_checkout_sessions.status). */
const STATUS_MAP: Record<string, ArafStatus> = {
  CUSTOMER_ACTION_REQUIRED: "application_pending",
  IN_PROGRESS: "application_in_progress",
  UNDER_REVIEW: "under_review",
  ELIGIBLE: "offer_available",
  SUBMITTED: "offer_accepted",
  APPROVED: "settlement_pending",
  VENDOR_PAYMENT_PENDING: "settlement_pending",
  VENDOR_PAYMENT_CONFIRMED: "settlement_pending",
  READY_FOR_RELEASE: "settled",
  DISPATCHED: "settled",
  DELIVERED: "settled",
  COMPLETED: "settled",
  DECLINED: "declined",
  CANCELLED: "cancelled",
  EXPIRED: "expired",
};
const RELEASED = new Set(["AUTHORIZED", "CONSUMED"]);

/** Nigerian numbers in E.164 (+234…); anything else is passed through unchanged. */
function e164(phone: string) {
  const digits = phone.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return digits;
  if (digits.startsWith("234")) return `+${digits}`;
  if (digits.startsWith("0") && digits.length === 11) return `+234${digits.slice(1)}`;
  return digits;
}

async function statusFor(orderNumber: string): Promise<ArafStatusResult & { externalSessionId: string | null }> {
  const order = await call<OrderResponse>("GET", `/api/v1/orders/${encodeURIComponent(orderNumber)}`);
  const app = order.application;
  if (!app) return { status: "initiated", externalSessionId: null };
  let status: ArafStatus = STATUS_MAP[app.status] ?? "application_in_progress";
  let settlement: ArafStatusResult["settlement"];
  if (status === "settled") {
    // Never settle on the status alone: the release authorisation must exist and be confirmed by the API.
    const ref = app.release?.reference;
    const release = ref ? await call<ReleaseResponse>("GET", `/api/v1/releases/${encodeURIComponent(ref)}`) : null;
    if (release && RELEASED.has(release.status)) {
      settlement = { reference: release.reference, amountMinor: release.authorized_amount, currency: release.currency ?? "NGN" };
    } else {
      status = "settlement_pending";
    }
  }
  return { status, settlement, externalSessionId: app.checkout_session_id };
}

export const liveClient: ArafClient = {
  get environment() {
    return config().environment;
  },

  async createSession(input) {
    const c = config();
    if (!c.vendorReference || !c.category) {
      throw new ArafUnavailableError("Pay with ARAF needs ARAF_VENDOR_REFERENCE and ARAF_ITEM_CATEGORY");
    }
    const items = input.items.map((i, n) => ({
      sku: `DD-${n + 1}`,
      name: i.name.trim().slice(0, 200),
      quantity: i.quantity,
      unit_amount: i.unitPriceMinor,
      category: c.category,
      vendor_reference: c.vendorReference,
    }));
    // Pay with ARAF requires the amount to equal the sum of the lines; delivery is financed as its own line.
    const linesTotal = items.reduce((s, i) => s + i.unit_amount * i.quantity, 0);
    if (input.amountMinor > linesTotal) {
      items.push({ sku: "DD-DELIVERY", name: "Delivery", quantity: 1, unit_amount: input.amountMinor - linesTotal, category: c.category, vendor_reference: c.vendorReference });
    } else if (input.amountMinor < linesTotal) {
      throw new ArafUnavailableError("Discounted orders can't be financed with Pay with ARAF yet");
    }
    const [firstName, ...rest] = input.customer.name.trim().split(/\s+/);
    const res = await call<SessionResponse>(
      "POST",
      "/api/v1/checkout/sessions",
      {
        merchant_order_reference: input.orderNumber,
        currency: input.currency,
        amount: input.amountMinor,
        items,
        customer: { email: input.customer.email, phone: e164(input.customer.phone), first_name: firstName, last_name: rest.join(" ") || undefined },
        return_url: input.returnUrl,
        cancel_url: input.cancelUrl,
      },
      { "Idempotency-Key": `dd-${input.sessionId}` },
    );
    return { externalSessionId: res.session_id, checkoutUrl: res.checkout_url, expiresAt: res.expires_at ?? null };
  },

  /** `reference` is this shop's order number (Pay with ARAF's merchant_order_reference). */
  async getStatus(orderNumber) {
    const { status, settlement } = await statusFor(orderNumber);
    return { status, settlement };
  },

  async verifyWebhook(rawBody, headers) {
    const secret = env().ARAF_WEBHOOK_SECRET;
    if (!secret) throw new ArafUnavailableError("ARAF_WEBHOOK_SECRET not configured");
    const check = verifySignature(secret, rawBody, headers.get("araf-signature"));
    if (!check.ok) throw new ArafUnavailableError(`webhook rejected: ${check.reason}`);
    let evt: { event_id?: string; created_at?: string; data?: { merchant_order_reference?: string | null } };
    try {
      evt = JSON.parse(rawBody);
    } catch {
      throw new ArafUnavailableError("webhook rejected: malformed payload");
    }
    const headerId = headers.get("araf-event-id");
    if (!evt.event_id || (headerId && headerId !== evt.event_id)) throw new ArafUnavailableError("webhook rejected: event id");
    const orderNumber = evt.data?.merchant_order_reference;
    if (!orderNumber) throw new ArafUnavailableError("webhook rejected: no order reference");
    // The webhook only says "something changed": read the authoritative state from the API.
    const current = await statusFor(orderNumber);
    if (!current.externalSessionId) throw new ArafUnavailableError("webhook rejected: no application for this order");
    return {
      eventId: evt.event_id,
      externalSessionId: current.externalSessionId,
      status: current.status,
      occurredAt: evt.created_at ?? new Date().toISOString(),
      settlement: current.settlement,
    };
  },
};
