/**
 * Pay with ARAF — merchant-side contract.
 *
 * The hosted customer journey belongs to Pay with ARAF. Dear and Daily only creates the
 * server-to-server checkout session and consumes signed lifecycle webhooks.
 */
export const ARAF_STATUSES = [
  "initiated", "application_pending", "application_in_progress", "under_review", "offer_available",
  "offer_accepted", "declined", "settlement_pending", "settled", "failed", "expired", "cancelled", "reversed",
] as const;
export type ArafStatus = (typeof ARAF_STATUSES)[number];

export type ArafCreateSessionInput = {
  sessionId: string;
  paymentReference: string;
  orderNumber: string;
  amountMinor: number;
  currency: string;
  vendorReference: string;
  customer: { name: string; email: string; phone: string };
  /** Item quantities and unit prices are sent separately; amounts are integer kobo. */
  items: { sku: string; name: string; category: string; quantity: number; unitPriceMinor: number }[];
  returnUrl: string;
  cancelUrl: string;
};

export type ArafCreateSessionResult = { externalSessionId: string; applicationReference?: string | null; checkoutUrl: string; expiresAt: string | null };

export type ArafStatusResult = {
  status: ArafStatus;
  settlement?: { reference: string; amountMinor: number; currency: string };
  offerSummary?: Record<string, unknown>;
};

export type ArafWebhookEvent = {
  eventId: string;
  eventType?: string;
  externalSessionId: string | null;
  applicationReference?: string | null;
  merchantOrderReference?: string | null;
  resourceVersion?: number | null;
  livemode?: boolean;
  status: ArafStatus | null;
  occurredAt: string;
  settlement?: { reference: string; amountMinor: number; currency: string };
  releaseReference?: string;
  releaseStatus?: "AUTHORIZED" | "SUSPENDED" | "CONSUMED" | "REVOKED";
  offerSummary?: Record<string, unknown>;
};

export interface ArafClient {
  readonly environment: "sandbox" | "production";
  createSession(input: ArafCreateSessionInput): Promise<ArafCreateSessionResult>;
  getStatus(externalSessionId: string): Promise<ArafStatusResult>;
  /** Verify the exact raw body, timestamp and event id before returning an event. */
  verifyWebhook(rawBody: string, headers: Headers): Promise<ArafWebhookEvent>;
}

export class ArafUnavailableError extends Error {
  constructor(message = "Pay with ARAF is not available") {
    super(message);
    this.name = "ArafUnavailableError";
  }
}
