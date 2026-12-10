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

/** Live ARAF is implemented against the Pay with ARAF partner API v1 (live-client.ts). */
export const LIVE_ARAF_IMPLEMENTED = true;

export function arafAvailable() {
  const mode = env().ARAF_MODE;
  return (mode === "simulator" && arafSimulatorPermitted()) || (mode === "live" && LIVE_ARAF_IMPLEMENTED);
}

export * from "./types";
