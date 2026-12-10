import "server-only";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /**
   * Which deployment this is. Vercel runs both hosted sites with NODE_ENV=production, so this is what
   * tells the investor/client demo apart from the real shop. Unset → derived from NODE_ENV
   * (production build → "production", the safe default).
   */
  APP_ENV: z.enum(["development", "demo", "production"]).optional(),
  NEXT_PUBLIC_SITE_URL: z.string().url().default("http://localhost:3000"),
  PAYMENT_ENVIRONMENT: z.enum(["test", "live"]).default("test"),
  NEXT_PUBLIC_SUPABASE_URL: z.string().url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(20),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  CRON_SECRET: z.string().min(16).optional(),
  PAYSTACK_SECRET_KEY: z.string().optional(),
  FLUTTERWAVE_SECRET_KEY: z.string().optional(),
  FLUTTERWAVE_WEBHOOK_HASH: z.string().optional(),
  ARAF_MODE: z.enum(["simulator", "live", "disabled"]).default("disabled"),
  ARAF_BASE_URL: z.string().url().optional().or(z.literal("")),
  ARAF_CLIENT_ID: z.string().optional(),
  ARAF_CLIENT_SECRET: z.string().optional(),
  ARAF_MERCHANT_ID: z.string().optional(),
  ARAF_WEBHOOK_SECRET: z.string().optional(),
  ARAF_RETURN_URL: z.string().optional(),
  ARAF_CANCEL_URL: z.string().optional(),
  /** Pay with ARAF vendor reference this shop is registered under (the shop sells its own goods). */
  ARAF_VENDOR_REFERENCE: z.string().optional(),
  /** Pay with ARAF product category approved for the shop's goods, e.g. "groceries". */
  ARAF_ITEM_CATEGORY: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  TERMII_API_KEY: z.string().optional(),
  TERMII_SENDER_ID: z.string().optional(),
});

export type AppEnv = "development" | "demo" | "production";
export type Env = Omit<z.infer<typeof schema>, "APP_ENV"> & { APP_ENV: AppEnv };

let cached: Env | undefined;

/** Validated server environment. Throws a clear error listing missing/invalid keys (never their values). */
export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const keys = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid server environment configuration: ${keys}`);
  }
  const data: Env = { ...parsed.data, APP_ENV: parsed.data.APP_ENV ?? (parsed.data.NODE_ENV === "production" ? "production" : "development") };
  if (data.APP_ENV === "production" && data.ARAF_MODE === "simulator") {
    // The ARAF simulator must never run on the real shop.
    data.ARAF_MODE = "disabled";
  }
  if (data.APP_ENV === "demo") {
    // The demo never moves real money: force test mode and ignore any live payment keys.
    data.PAYMENT_ENVIRONMENT = "test";
    if (data.PAYSTACK_SECRET_KEY?.startsWith("sk_live_")) data.PAYSTACK_SECRET_KEY = undefined;
    if (data.FLUTTERWAVE_SECRET_KEY && !data.FLUTTERWAVE_SECRET_KEY.startsWith("FLWSECK_TEST-")) data.FLUTTERWAVE_SECRET_KEY = undefined;
  }
  cached = data;
  return cached;
}

/** Process-level view of APP_ENV for code that can't call env() (e.g. next.config, robots without DB keys). */
export function appEnv(): AppEnv {
  const v = process.env.APP_ENV;
  if (v === "development" || v === "demo" || v === "production") return v;
  return process.env.NODE_ENV === "production" ? "production" : "development";
}

export const isDemo = () => env().APP_ENV === "demo";

/** The ARAF simulator runs in development and on the demo — never on the real shop. */
export const arafSimulatorPermitted = () => env().ARAF_MODE === "simulator" && env().APP_ENV !== "production";

export const siteUrl = () => env().NEXT_PUBLIC_SITE_URL.replace(/\/$/, "");
