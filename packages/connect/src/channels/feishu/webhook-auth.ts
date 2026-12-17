import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

/** Authenticate the HTTP event envelope before the SDK's autoChallenge path. */
export function verifyWebhookSignature(
  headers: IncomingHttpHeaders,
  rawBody: Buffer,
  verificationToken: string | undefined,
  encryptKey: string | undefined,
  nowMs = Date.now(),
): boolean {
  const stamp = headers["x-lark-request-timestamp"];
  const nonce = headers["x-lark-request-nonce"];
  const signature = headers["x-lark-signature"];
  if (typeof stamp !== "string" || !/^\d{1,12}$/.test(stamp) || typeof nonce !== "string" || typeof signature !== "string") return false;
  if (!Number.isFinite(nowMs)) return false;
  const sentAt = Number(stamp) * 1000;
  if (!Number.isFinite(sentAt) || nowMs - sentAt > 5 * 60 * 1000) return false;
  if (!/^[0-9a-f]+$/i.test(signature)) return false;
  const given = Buffer.from(signature, "hex");
  // Encrypted envelopes use the callback encryption key. Plaintext
  // challenges use the verification token even if an encryption key exists.
  let encrypted = false;
  try {
    const envelope: unknown = JSON.parse(rawBody.toString("utf8"));
    encrypted = typeof envelope === "object" && envelope !== null && !Array.isArray(envelope) && Object.hasOwn(envelope, "encrypt");
  } catch { /* parser rejects malformed JSON as before */ }
  const secret = encrypted ? encryptKey : verificationToken;
  if (!secret) {
    // Preserve the SDK's existing choice for plain callbacks configured with
    // only an encryption key. Missing both credentials still fails closed.
    if (encrypted || encryptKey === undefined) return false;
    const fallback = createHash("sha1").update(stamp + nonce + encryptKey).update(rawBody).digest();
    return fallback.length === given.length && timingSafeEqual(given, fallback);
  }
  const expected = createHash(encrypted ? "sha256" : "sha1").update(stamp + nonce + secret).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}
