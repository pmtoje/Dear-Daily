import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Signature scheme used by Pay with ARAF (ARAF-Signature header) and by the simulator (x-araf-signature):
 *   x-araf-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>
 * Events older than the tolerance are rejected (replay protection); event ids are also de-duplicated in the DB.
 */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export function signPayload(secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

export function verifySignature(secret: string, rawBody: string, header: string | null, now = Math.floor(Date.now() / 1000)) {
  if (!header) return { ok: false as const, reason: "missing signature" };
  let t = NaN;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t") t = Number(v);
    else if (k === "v1" && v) sigs.push(v); // several v1 values are sent while a secret is being rotated
  }
  if (!Number.isFinite(t) || !sigs.length) return { ok: false as const, reason: "malformed signature" };
  if (Math.abs(now - t) > SIGNATURE_TOLERANCE_SECONDS) return { ok: false as const, reason: "stale timestamp" };
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex"), "hex");
  const match = sigs.some((v1) => {
    const a = Buffer.from(v1, "hex");
    return a.length === expected.length && timingSafeEqual(a, expected);
  });
  return match ? { ok: true as const } : { ok: false as const, reason: "bad signature" };
}
