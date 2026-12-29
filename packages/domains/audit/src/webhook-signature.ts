/**
 * How a delivery of an outbound webhook is signed: `t=<seconds since 1970>,v1=<hex>`, where the hex is the HMAC-SHA256,
 * with the webhook's secret, of the seconds, a dot and the exact body. The time is that of the try, so a receiver can
 * refuse a delivery that somebody recorded and sends again later.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const hmacHex = (secret: string, seconds: number, body: string): string => createHmac("sha256", secret).update(`${seconds}.${body}`, "utf8").digest("hex");

/** The value of the signature header for this body, signed at `at`. */
export const signDelivery = (secret: string, body: string, at: Date): string => {
  const seconds = Math.floor(at.getTime() / 1000);
  return `t=${seconds},v1=${hmacHex(secret, seconds, body)}`;
};

/** How old a signature may be, and how far ahead the sender's clock, for a receiver that goes by `verifyDelivery`. */
export const SIGNATURE_TOLERANCE_SEC = 300;

/**
 * Whether a signature header is this webhook's for exactly this body, and no older than the tolerance. Compared in
 * constant time. What a receiver does, written here so that the two cannot come to disagree.
 */
export const verifyDelivery = (
  secret: string,
  body: string,
  header: string | undefined,
  now: Date,
  toleranceSec: number = SIGNATURE_TOLERANCE_SEC,
): boolean => {
  if (!header || !secret) return false;
  const parts = new Map(header.split(",").map((part) => {
    const [name = "", ...value] = part.trim().split("=");
    return [name, value.join("=")] as const;
  }));
  const [seconds, signature] = [parts.get("t") ?? "", parts.get("v1") ?? ""];
  if (!/^\d{1,12}$/.test(seconds) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  // Said this way round, a time or a tolerance that is no number lets nothing through.
  if (!(Math.abs(now.getTime() / 1000 - Number(seconds)) <= toleranceSec)) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(hmacHex(secret, Number(seconds), body), "hex"));
};
