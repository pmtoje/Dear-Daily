import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BASE = {
  NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key-for-unit-tests-000000",
  SUPABASE_SERVICE_ROLE_KEY: "service-key-for-unit-tests-0000",
};
const saved = { ...process.env };

async function load(vars: Record<string, string>) {
  for (const k of ["APP_ENV", "ARAF_MODE", "ARAF_SECRET_KEY", "ARAF_VENDOR_REFERENCE", "ARAF_WEBHOOK_SECRET", "ARAF_BASE_URL", "PAYMENT_ENVIRONMENT", "PAYSTACK_SECRET_KEY", "FLUTTERWAVE_SECRET_KEY"]) delete process.env[k];
  Object.assign(process.env, BASE, vars);
  vi.resetModules();
  return import("@/lib/env");
}

describe("APP_ENV: demo vs production", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    process.env = { ...saved };
  });

  it("defaults a production build to the real shop (simulator off)", async () => {
    const m = await load({ NODE_ENV: "production", ARAF_MODE: "simulator" });
    expect(m.env().APP_ENV).toBe("production");
    expect(m.env().ARAF_MODE).toBe("disabled");
    expect(m.arafSimulatorPermitted()).toBe(false);
  });

  it("allows the ARAF simulator on the demo even though Vercel builds with NODE_ENV=production", async () => {
    const m = await load({ NODE_ENV: "production", APP_ENV: "demo", ARAF_MODE: "simulator" });
    expect(m.isDemo()).toBe(true);
    expect(m.arafSimulatorPermitted()).toBe(true);
  });

  it("never lets the demo take real money", async () => {
    const m = await load({
      NODE_ENV: "production",
      APP_ENV: "demo",
      PAYMENT_ENVIRONMENT: "live",
      PAYSTACK_SECRET_KEY: "sk_live_abc",
      FLUTTERWAVE_SECRET_KEY: "FLWSECK-abc",
    });
    expect(m.env().PAYMENT_ENVIRONMENT).toBe("test");
    expect(m.env().PAYSTACK_SECRET_KEY).toBeUndefined();
    expect(m.env().FLUTTERWAVE_SECRET_KEY).toBeUndefined();
  });

  it("keeps test keys on the demo", async () => {
    const m = await load({ NODE_ENV: "production", APP_ENV: "demo", PAYSTACK_SECRET_KEY: "sk_test_abc", FLUTTERWAVE_SECRET_KEY: "FLWSECK_TEST-abc" });
    expect(m.env().PAYSTACK_SECRET_KEY).toBe("sk_test_abc");
    expect(m.env().FLUTTERWAVE_SECRET_KEY).toBe("FLWSECK_TEST-abc");
  });

  it("disables sandbox Pay with ARAF keys on the production storefront", async () => {
    const m = await load({
      NODE_ENV: "production",
      APP_ENV: "production",
      PAYMENT_ENVIRONMENT: "test",
      ARAF_MODE: "live",
      ARAF_SECRET_KEY: "sk_test_sandbox",
      ARAF_VENDOR_REFERENCE: "self",
      ARAF_WEBHOOK_SECRET: "whsec_sandbox",
    });
    expect(m.env().ARAF_MODE).toBe("disabled");
  });

  it("allows production Pay with ARAF only with a live key and live payment environment", async () => {
    const m = await load({
      NODE_ENV: "production",
      APP_ENV: "production",
      PAYMENT_ENVIRONMENT: "live",
      ARAF_MODE: "live",
      ARAF_SECRET_KEY: "sk_live_production",
      ARAF_VENDOR_REFERENCE: "self",
      ARAF_WEBHOOK_SECRET: "whsec_production",
    });
    expect(m.env().ARAF_MODE).toBe("live");
  });

  it("refuses the simulator on production even when asked for", async () => {
    const m = await load({ NODE_ENV: "production", APP_ENV: "production", ARAF_MODE: "simulator" });
    expect(m.arafSimulatorPermitted()).toBe(false);
  });
});
