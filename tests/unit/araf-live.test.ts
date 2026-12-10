import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { signPayload, verifySignature } from "@/lib/payments/araf/signature";
import { transitionPath } from "@/lib/payments/araf/service";
import type { ArafClient } from "@/lib/payments/araf/types";

const SECRET = "unit-test-araf-webhook-secret";
const BASE = "https://api.payw-araf.test";
let live: ArafClient;

beforeAll(async () => {
  Object.assign(process.env, {
    ARAF_BASE_URL: BASE,
    ARAF_CLIENT_SECRET: "sk_test_unit_tests_only",
    ARAF_VENDOR_REFERENCE: "VENDOR-DEAR-DAILY",
    ARAF_ITEM_CATEGORY: "groceries",
  });
  live = (await import("@/lib/payments/araf/live-client")).liveClient;
});
afterEach(() => vi.unstubAllGlobals());

type Call = { url: string; init: RequestInit };
function mockFetch(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const path = url.replace(BASE, "");
    const key = Object.keys(routes).find((k) => path === k || path.startsWith(`${k}?`));
    if (!key) return new Response(JSON.stringify({ error: { code: "NOT_FOUND" } }), { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }));
  return calls;
}

describe("Pay with ARAF webhook signature (ARAF-Signature)", () => {
  const body = JSON.stringify({ event_id: "evt_1" });
  it("accepts any of several v1 signatures sent during secret rotation", () => {
    const t = Math.floor(Date.now() / 1000);
    const good = signPayload(SECRET, body, t).split(",")[1];
    expect(verifySignature(SECRET, body, `t=${t},v1=${"0".repeat(64)},${good}`).ok).toBe(true);
  });
});

describe("transition path", () => {
  it("walks the allowed steps when Pay with ARAF is ahead", () => {
    expect(transitionPath("application_pending", "settlement_pending")).toEqual(["application_in_progress", "offer_available", "offer_accepted", "settlement_pending"]);
    expect(transitionPath("offer_accepted", "settled")).toEqual(["settled"]);
    expect(transitionPath("settled", "settled")).toEqual([]);
  });
  it("refuses impossible moves", () => expect(transitionPath("declined", "settled")).toBeNull());
});

describe("live Pay with ARAF client", () => {
  it("creates a hosted checkout session with integer kobo lines, delivery and an idempotency key", async () => {
    const calls = mockFetch({ "/api/v1/checkout/sessions": { session_id: "cs_123", checkout_url: "https://checkout.test/c/cs_123", expires_at: "2026-12-11T00:00:00Z" } });
    const res = await live.createSession({
      sessionId: "11111111-1111-1111-1111-111111111111",
      orderNumber: "DD-1001",
      amountMinor: 2_650_000,
      currency: "NGN",
      customer: { name: "Ada Obi", email: "ada@example.com", phone: "08031234567" },
      items: [{ name: "Granola 500g", quantity: 2, unitPriceMinor: 1_200_000 }],
      returnUrl: "https://shop.test/checkout/confirmation",
      cancelUrl: "https://shop.test/checkout/payment",
    });
    expect(res).toEqual({ externalSessionId: "cs_123", checkoutUrl: "https://checkout.test/c/cs_123", expiresAt: "2026-12-11T00:00:00Z" });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.amount).toBe(2_650_000);
    expect(body.items.reduce((s: number, i: { unit_amount: number; quantity: number }) => s + i.unit_amount * i.quantity, 0)).toBe(2_650_000);
    expect(body.items[1]).toMatchObject({ name: "Delivery", unit_amount: 250_000, vendor_reference: "VENDOR-DEAR-DAILY", category: "groceries" });
    expect(body.customer).toMatchObject({ phone: "+2348031234567", first_name: "Ada", last_name: "Obi" });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk_test_unit_tests_only");
    expect(headers["Idempotency-Key"]).toBe("dd-11111111-1111-1111-1111-111111111111");
  });

  it("reports an API refusal instead of opening nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: "RETURN_URL_NOT_APPROVED" } }), { status: 422 })));
    await expect(
      live.createSession({ sessionId: "s", orderNumber: "DD-1", amountMinor: 100, currency: "NGN", customer: { name: "A", email: "a@b.c", phone: "+2348000000000" }, items: [{ name: "x", quantity: 1, unitPriceMinor: 100 }], returnUrl: "r", cancelUrl: "c" }),
    ).rejects.toThrow(/RETURN_URL_NOT_APPROVED/);
  });

  it("settles a webhook only after the release is confirmed through the API", async () => {
    mockFetch({
      "/api/v1/orders/DD-1001": { merchant_order_reference: "DD-1001", status: "READY_FOR_RELEASE", application: { reference: "APP-1", status: "READY_FOR_RELEASE", checkout_session_id: "cs_123", release: { reference: "REL-1", status: "AUTHORIZED", authorized: true } } },
      "/api/v1/releases/REL-1": { reference: "REL-1", status: "AUTHORIZED", release_authorized: true, authorized_amount: 2_650_000, currency: "NGN", payment_status: "CONFIRMED" },
    });
    const raw = JSON.stringify({ event_id: "evt_9", event: "goods.release_authorized", created_at: "2026-12-10T10:00:00Z", data: { merchant_order_reference: "DD-1001", status: "READY_FOR_RELEASE" } });
    const evt = await live.verifyWebhook(raw, new Headers({ "araf-signature": signPayload(SECRET, raw), "araf-event-id": "evt_9" }));
    expect(evt).toMatchObject({ eventId: "evt_9", externalSessionId: "cs_123", status: "settled", settlement: { reference: "REL-1", amountMinor: 2_650_000, currency: "NGN" } });
  });

  it("does not settle when the release is not authorised", async () => {
    mockFetch({
      "/api/v1/orders/DD-1001": { merchant_order_reference: "DD-1001", status: "READY_FOR_RELEASE", application: { reference: "APP-1", status: "READY_FOR_RELEASE", checkout_session_id: "cs_123", release: { reference: "REL-1" } } },
      "/api/v1/releases/REL-1": { reference: "REL-1", status: "SUSPENDED", release_authorized: false, authorized_amount: 2_650_000, payment_status: "CONFIRMED" },
    });
    const raw = JSON.stringify({ event_id: "evt_10", data: { merchant_order_reference: "DD-1001" } });
    const evt = await live.verifyWebhook(raw, new Headers({ "araf-signature": signPayload(SECRET, raw) }));
    expect(evt.status).toBe("settlement_pending");
    expect(evt.settlement).toBeUndefined();
  });

  it("rejects an unsigned webhook without calling the API", async () => {
    const calls = mockFetch({});
    const raw = JSON.stringify({ event_id: "evt_11", data: { merchant_order_reference: "DD-1001" } });
    await expect(live.verifyWebhook(raw, new Headers({ "araf-signature": signPayload("wrong", raw) }))).rejects.toThrow(/bad signature/);
    expect(calls).toHaveLength(0);
  });
});
