import "server-only";
import { arafSimulatorPermitted, env } from "@/lib/env";
import { liveClient } from "./live-client";
import { simulatorClient } from "./simulator-client";
import { ArafUnavailableError, type ArafClient } from "./types";

export function arafClient(): ArafClient {
  const mode = env().ARAF_MODE;
  if (mode === "simulator" && arafSimulatorPermitted()) return simulatorClient;
  if (mode === "live") return liveClient;
  throw new ArafUnavailableError();
}

export const LIVE_ARAF_IMPLEMENTED = true;

export function arafAvailable() {
  const e = env();
  if (e.ARAF_MODE === "simulator") return arafSimulatorPermitted();
  if (e.ARAF_MODE !== "live" || !e.ARAF_SECRET_KEY || !e.ARAF_VENDOR_REFERENCE || !e.ARAF_WEBHOOK_SECRET) return false;
  const testKey = e.ARAF_SECRET_KEY.startsWith("sk_test_");
  const liveKey = e.ARAF_SECRET_KEY.startsWith("sk_live_");
  return (e.PAYMENT_ENVIRONMENT === "test" && testKey) || (e.PAYMENT_ENVIRONMENT === "live" && liveKey);
}

export * from "./types";
