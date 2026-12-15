import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const ENV: Record<string, string> = {
  NODE_ENV: "test",
  APP_ENV: "development",
  PAYMENT_ENVIRONMENT: "test",
  ARAF_MODE: "live",
  ARAF_SECRET_KEY: "sk_test_unit_key",
  ARAF_VENDOR_REFERENCE: "self",
  ARAF_WEBHOOK_SECRET: "whsec_unit_secret",
  NEXT_PUBLIC_SITE_URL: "https://dear-daily.example",
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key-for-unit-tests-000000",
  SUPABASE_SERVICE_ROLE_KEY: "service-key-for-unit-tests-0000",
};

beforeEach(() => {
  vi.resetModules();
  for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("Pay with ARAF live adapter", () => {
  it("creates an idempotent hosted checkout using exact item quantities and kobo prices", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      session_id: "cs_test_123",
      application_reference: "ARAF-2026-000123",
      checkout_url: "https://sandbox.araf.ng/c/cs_test_123",
      expires_at: "2026-12-15T00:00:00.000Z",
      livemode: false,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { liveClient } = await import("@/lib/payments/araf/live-client");

    const result = await liveClient.createSession({
      sessionId: "local-session",
      paymentReference: "DD-ORDER-123-ABC",
      orderNumber: "DD-ORDER-123",
      amountMinor: 5000,
      currency: "NGN",
      vendorReference: "self",
      customer: { name: "Ada Lovelace", email: "ada@example.com", phone: "+2348012345678" },
      items: [{ sku: "FOOD-1", name: "Cultured Food", category: "food", quantity: 2, unitPriceMinor: 2500 }],
      returnUrl: "https://dear-daily.example/checkout/confirmation",
      cancelUrl: "https://dear-daily.example/checkout/payment",
    });

    expect(result).toMatchObject({
      externalSessionId: "cs_test_123",
      applicationReference: "ARAF-2026-000123",
      checkoutUrl: "https://sandbox.araf.ng/c/cs_test_123",
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.sandbox.araf.ng/api/v1/checkout/sessions");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer sk_test_unit_key");
    expect(headers.get("Idempotency-Key")).toBe("deardaily:DD-ORDER-123-ABC");
    const payload = JSON.parse(String(init.body));
    expect(payload.items[0]).toMatchObject({
      quantity: 2,
      unit_amount: 2500,
      vendor_reference: "self",
      category: "food",
    });
    expect(payload.amount).toBe(5000);
  });

  it("verifies the documented signed vendor-payment webhook and parses the settlement", async () => {
    const { liveClient } = await import("@/lib/payments/araf/live-client");
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      event_id: "evt_araf_123",
      event: "vendor.payment_confirmed",
      version: "1.0",
      created_at: new Date().toISOString(),
      livemode: false,
      resource_version: 12,
      data: {
        application_reference: "ARAF-2026-000123",
        merchant_order_reference: "DD-ORDER-123",
        checkout_session_id: "cs_test_123",
        vendor_payment_amount: 5000,
        currency: "NGN",
        payment_reference: "PAY-ARAF-123",
      },
    });
    const signature = createHmac("sha256", ENV.ARAF_WEBHOOK_SECRET).update(`${timestamp}.${raw}`).digest("hex");
    const event = await liveClient.verifyWebhook(raw, new Headers({
      "ARAF-Signature": `t=${timestamp},v1=${signature}`,
      "ARAF-Timestamp": String(timestamp),
      "ARAF-Event-Id": "evt_araf_123",
    }));

    expect(event).toMatchObject({
      eventId: "evt_araf_123",
      eventType: "vendor.payment_confirmed",
      applicationReference: "ARAF-2026-000123",
      externalSessionId: "cs_test_123",
      merchantOrderReference: "DD-ORDER-123",
      resourceVersion: 12,
      status: "settled",
      settlement: { reference: "PAY-ARAF-123", amountMinor: 5000, currency: "NGN" },
    });
  });

  it("rejects a webhook when its event-id header does not match the signed payload", async () => {
    const { liveClient } = await import("@/lib/payments/araf/live-client");
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({ event_id: "evt_payload", event: "application.created", livemode: false, data: {} });
    const signature = createHmac("sha256", ENV.ARAF_WEBHOOK_SECRET).update(`${timestamp}.${raw}`).digest("hex");
    await expect(liveClient.verifyWebhook(raw, new Headers({
      "ARAF-Signature": `t=${timestamp},v1=${signature}`,
      "ARAF-Timestamp": String(timestamp),
      "ARAF-Event-Id": "evt_other",
    }))).rejects.toThrow("event id header does not match");
  });
});
