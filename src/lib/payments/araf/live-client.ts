import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { ArafUnavailableError, type ArafClient, type ArafCreateSessionInput, type ArafStatus } from "./types";

type GatewayEnvironment = "sandbox" | "production";
type ApiConfig = { key: string; baseUrl: string; environment: GatewayEnvironment; vendorReference: string };

function config(): ApiConfig {
  const e = env();
  const key = e.ARAF_SECRET_KEY?.trim();
  const vendorReference = e.ARAF_VENDOR_REFERENCE?.trim();
  if (!key || !vendorReference) throw new ArafUnavailableError("Pay with ARAF API key or approved vendor reference is missing");

  const environment: GatewayEnvironment = key.startsWith("sk_test_")
    ? "sandbox"
    : key.startsWith("sk_live_")
      ? "production"
      : (() => { throw new ArafUnavailableError("Pay with ARAF key must start with sk_test_ or sk_live_"); })();

  if ((e.PAYMENT_ENVIRONMENT === "test") !== (environment === "sandbox")) {
    throw new ArafUnavailableError("Pay with ARAF key environment does not match PAYMENT_ENVIRONMENT");
  }

  const configuredBase = e.ARAF_BASE_URL?.trim();
  const baseUrl = (configuredBase || (environment === "sandbox" ? "https://api.sandbox.araf.ng" : "https://api.araf.ng")).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ArafUnavailableError("Pay with ARAF API base URL is invalid");
  }
  if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(parsed.hostname)) {
    throw new ArafUnavailableError("Pay with ARAF API must use HTTPS");
  }
  return { key, baseUrl: `${baseUrl.replace(/\/api\/v1$/i, "")}/api/v1`, environment, vendorReference };
}

function endpoint(path: string) {
  const c = config();
  return { c, url: `${c.baseUrl}${path.startsWith("/") ? path : `/${path}`}` };
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { c, url } = endpoint(path);
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    signal: init.signal ?? AbortSignal.timeout(15_000),
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${c.key}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => null) as
    | { error?: { code?: string; message?: string; correlation_id?: string }; [key: string]: unknown }
    | null;
  if (!response.ok) {
    const code = body?.error?.code ?? `HTTP_${response.status}`;
    const message = body?.error?.message ?? "Pay with ARAF request failed";
    throw new ArafUnavailableError(`Pay with ARAF ${code}: ${message}`);
  }
  if (!body) throw new ArafUnavailableError("Pay with ARAF returned an unreadable response");
  return body as T;
}

const STATUS_MAP: Record<string, ArafStatus> = {
  IN_PROGRESS: "application_in_progress",
  CUSTOMER_ACTION_REQUIRED: "application_in_progress",
  UNDER_REVIEW: "under_review",
  ELIGIBLE: "offer_available",
  SUBMITTED: "under_review",
  APPROVED: "offer_accepted",
  VENDOR_PAYMENT_PENDING: "settlement_pending",
  VENDOR_PAYMENT_CONFIRMED: "settled",
  DECLINED: "declined",
  CANCELLED: "cancelled",
  EXPIRED: "expired",
  ON_HOLD: "under_review",
};

const EVENT_STATUS: Record<string, ArafStatus> = {
  "application.created": "application_pending",
  "application.action_required": "application_in_progress",
  "application.under_review": "under_review",
  "application.eligible": "offer_available",
  "application.submitted": "under_review",
  "application.declined": "declined",
  "application.cancelled": "cancelled",
  "application.expired": "expired",
  "financing.approved": "offer_accepted",
  "financing.booked": "settlement_pending",
  "vendor.payment_pending": "settlement_pending",
  "vendor.payment_failed": "failed",
  "vendor.payment_confirmed": "settled",
  "vendor.payment_reversed": "reversed",
};

function safeSignatureEqual(a: string, b: string) {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
}

function verifyGatewaySignature(rawBody: string, headers: Headers) {
  const secret = env().ARAF_WEBHOOK_SECRET;
  if (!secret) throw new ArafUnavailableError("ARAF_WEBHOOK_SECRET is not configured");

  const header = headers.get("ARAF-Signature");
  if (!header) throw new ArafUnavailableError("Missing ARAF-Signature header");
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.trim().split("=", 2);
    if (key === "t" && /^\d+$/.test(value ?? "")) timestamp = Number(value);
    if (key === "v1" && /^[0-9a-f]{64}$/i.test(value ?? "")) signatures.push(value.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) throw new ArafUnavailableError("Malformed ARAF-Signature header");
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300) throw new ArafUnavailableError("Stale ARAF webhook signature");
  const timestampHeader = headers.get("ARAF-Timestamp");
  if (!timestampHeader || timestampHeader !== String(timestamp)) throw new ArafUnavailableError("Missing or mismatched ARAF-Timestamp header");
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  if (!signatures.some((signature) => safeSignatureEqual(signature, expected))) {
    throw new ArafUnavailableError("Invalid ARAF webhook signature");
  }
  const eventId = headers.get("ARAF-Event-Id");
  if (!eventId) throw new ArafUnavailableError("Missing ARAF-Event-Id header");
  return eventId;
}

export async function verifyReleaseAuthorization(reference: string, expectedOrderNumber: string, expectedAmountMinor: number) {
  const result = await request<{
    reference: string;
    status: "AUTHORIZED" | "SUSPENDED" | "CONSUMED" | "REVOKED";
    release_authorized: boolean;
    merchant_order_reference: string;
    authorized_amount: number;
    currency: string;
    livemode: boolean;
  }>(`/releases/${encodeURIComponent(reference)}`);
  const expectedLiveMode = config().environment === "production";
  if (result.reference !== reference || result.merchant_order_reference !== expectedOrderNumber || result.authorized_amount !== expectedAmountMinor) {
    throw new ArafUnavailableError("Pay with ARAF release authorization does not match this order.");
  }
  if (result.currency !== "NGN" || result.livemode !== expectedLiveMode) {
    throw new ArafUnavailableError("Pay with ARAF release authorization environment or currency does not match this order.");
  }
  if (result.release_authorized !== (result.status === "AUTHORIZED")) {
    throw new ArafUnavailableError("Pay with ARAF release authorization response is inconsistent.");
  }
  return { reference: result.reference, status: result.status, authorized: result.status === "AUTHORIZED" && result.release_authorized === true };
}

export const liveClient: ArafClient = {
  get environment() {
    return config().environment;
  },

  async createSession(input: ArafCreateSessionInput) {
    const c = config();
    if (input.vendorReference !== c.vendorReference) {
      throw new ArafUnavailableError("The order vendor reference does not match ARAF_VENDOR_REFERENCE");
    }
    const itemsTotal = input.items.reduce((sum, item) => sum + item.unitPriceMinor * item.quantity, 0);
    if (!Number.isSafeInteger(input.amountMinor) || itemsTotal !== input.amountMinor) {
      throw new ArafUnavailableError("ARAF cart line totals do not match the order total");
    }

    const payload = {
      merchant_order_reference: input.orderNumber,
      currency: input.currency,
      amount: input.amountMinor,
      items: input.items.map((item) => ({
        sku: item.sku,
        name: item.name,
        quantity: item.quantity,
        unit_amount: item.unitPriceMinor,
        category: item.category,
        vendor_reference: c.vendorReference,
      })),
      customer: {
        email: input.customer.email,
        phone: input.customer.phone,
        first_name: input.customer.name.trim().split(/\s+/)[0],
        last_name: input.customer.name.trim().split(/\s+/).slice(1).join(" ") || input.customer.name.trim(),
      },
      return_url: input.returnUrl,
      cancel_url: input.cancelUrl,
      metadata: { platform: "dear-and-daily", order_number: input.orderNumber },
    };

    const result = await request<{
      session_id: string;
      application_reference?: string;
      checkout_url: string;
      expires_at?: string | null;
      livemode: boolean;
    }>("/checkout/sessions", {
      method: "POST",
      headers: { "Idempotency-Key": `deardaily:${input.paymentReference}` },
      body: JSON.stringify(payload),
    });

    if (!result.session_id || !result.checkout_url || result.livemode !== (c.environment === "production")) {
      throw new ArafUnavailableError("Pay with ARAF returned an invalid or mismatched checkout session");
    }
    const checkout = new URL(result.checkout_url);
    const expectedCheckoutHost = c.environment === "sandbox" ? "sandbox.araf.ng" : "www.araf.ng";
    if (checkout.protocol !== "https:" || checkout.hostname !== expectedCheckoutHost) {
      throw new ArafUnavailableError("Pay with ARAF returned a checkout URL outside its approved environment host");
    }
    return {
      externalSessionId: result.session_id,
      applicationReference: result.application_reference ?? null,
      checkoutUrl: result.checkout_url,
      expiresAt: result.expires_at ?? null,
    };
  },

  async getStatus(externalSessionId: string) {
    const result = await request<{ application_status?: string | null }>(`/checkout/sessions/${encodeURIComponent(externalSessionId)}`);
    const status = result.application_status ? STATUS_MAP[result.application_status] : undefined;
    if (!status) throw new ArafUnavailableError("Pay with ARAF has no mapped application status for this session");
    return { status };
  },

  async verifyWebhook(rawBody: string, headers: Headers) {
    const headerEventId = verifyGatewaySignature(rawBody, headers);
    let payload: {
      event_id?: string;
      event?: string;
      created_at?: string;
      livemode?: boolean;
      resource_version?: number;
      data?: Record<string, unknown>;
    };
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new ArafUnavailableError("Malformed ARAF webhook JSON");
    }

    const eventId = payload.event_id;
    const eventType = payload.event;
    const data = payload.data ?? {};
    if (!eventId || !eventType || typeof payload.livemode !== "boolean") {
      throw new ArafUnavailableError("ARAF webhook is missing its event identity or environment");
    }
    if (headerEventId && headerEventId !== eventId) throw new ArafUnavailableError("ARAF event id header does not match the payload");
    const c = config();
    if (payload.livemode !== (c.environment === "production")) {
      throw new ArafUnavailableError("ARAF webhook environment does not match the configured API key");
    }

    const amount = data.vendor_payment_amount;
    const paymentReference = data.payment_reference;
    const settlement = eventType === "vendor.payment_confirmed" && typeof amount === "number" && typeof paymentReference === "string"
      ? { reference: paymentReference, amountMinor: amount, currency: typeof data.currency === "string" ? data.currency : "NGN" }
      : undefined;
    const status = EVENT_STATUS[eventType] ?? null;
    return {
      eventId,
      eventType,
      externalSessionId: typeof data.checkout_session_id === "string" ? data.checkout_session_id : null,
      applicationReference: typeof data.application_reference === "string" ? data.application_reference : null,
      merchantOrderReference: typeof data.merchant_order_reference === "string" ? data.merchant_order_reference : null,
      resourceVersion: typeof payload.resource_version === "number" ? payload.resource_version : null,
      livemode: payload.livemode,
      status,
      occurredAt: typeof payload.created_at === "string" ? payload.created_at : new Date().toISOString(),
      ...(settlement ? { settlement } : {}),
      ...(typeof data.release_reference === "string" ? { releaseReference: data.release_reference } : {}),
      ...(typeof data.offer_summary === "object" && data.offer_summary ? { offerSummary: data.offer_summary as Record<string, unknown> } : {}),
    };
  },
};
