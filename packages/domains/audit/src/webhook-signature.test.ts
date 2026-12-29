import { createHmac } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { SIGNATURE_TOLERANCE_SEC, signDelivery, verifyDelivery } from "./webhook-signature";

const SECRET = "whsec_0123456789abcdef";
const BODY = JSON.stringify({ id: "owd_1", type: "run.completed", data: { runId: "r1" } });
const AT = new Date("2026-06-01T12:00:00.000Z");
const SECONDS = Math.floor(AT.getTime() / 1000);

describe("the signature of a delivery", () => {
  // @spec INV-DISPATCH-127
  it("is the time of the try and the HMAC-SHA256 of that time, a dot and the exact body, as anybody can work out", () => {
    const header = signDelivery(SECRET, BODY, AT);
    expect(header).toBe(`t=${SECONDS},v1=${createHmac("sha256", SECRET).update(`${SECONDS}.${BODY}`).digest("hex")}`);
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifyDelivery(SECRET, BODY, header, AT)).toBe(true);
  });

  // @spec INV-DISPATCH-127
  it("holds for that body, that secret and that time alone", () => {
    const header = signDelivery(SECRET, BODY, AT);
    expect(verifyDelivery("whsec_another", BODY, header, AT)).toBe(false);
    expect(verifyDelivery(SECRET, `${BODY} `, header, AT)).toBe(false);
    expect(verifyDelivery(SECRET, BODY.replace("r1", "r2"), header, AT)).toBe(false);
    // The time is signed with the body, so that an old delivery cannot be given a new one.
    expect(verifyDelivery(SECRET, BODY, header.replace(`t=${SECONDS}`, `t=${SECONDS + 1}`), AT)).toBe(false);
  });

  // @spec INV-DISPATCH-127
  it("is refused once it is older than five minutes, or from further ahead than that, so that one that was overheard cannot be sent again later", () => {
    const header = signDelivery(SECRET, BODY, AT);
    const after = (seconds: number) => new Date(AT.getTime() + seconds * 1000);
    expect(SIGNATURE_TOLERANCE_SEC).toBe(300);
    expect(verifyDelivery(SECRET, BODY, header, after(300))).toBe(true);
    expect(verifyDelivery(SECRET, BODY, header, after(301))).toBe(false);
    expect(verifyDelivery(SECRET, BODY, header, after(-300))).toBe(true);
    expect(verifyDelivery(SECRET, BODY, header, after(-301))).toBe(false);
    expect(verifyDelivery(SECRET, BODY, header, after(86_400), 86_400)).toBe(true);
  });

  // @spec INV-DISPATCH-127
  it("is refused by a receiver whose clock or tolerance is no number, which would otherwise take a delivery of any age", () => {
    const header = signDelivery(SECRET, BODY, AT);
    expect(verifyDelivery(SECRET, BODY, header, new Date(Number.NaN))).toBe(false);
    expect(verifyDelivery(SECRET, BODY, header, new Date("when it came"))).toBe(false);
    expect(verifyDelivery(SECRET, BODY, header, AT, Number.NaN)).toBe(false);
    expect(verifyDelivery(SECRET, BODY, header, AT, -1)).toBe(false);
    // No limit is a limit that somebody chose.
    expect(verifyDelivery(SECRET, BODY, header, new Date(AT.getTime() + 10 * 86_400_000), Number.POSITIVE_INFINITY)).toBe(true);
  });

  it.each([
    [""],
    ["v1=abc"],
    [`t=${SECONDS}`],
    [`t=${SECONDS},v1=`],
    [`t=${SECONDS},v1=zz`],
    [`t=${SECONDS},v1=${"0".repeat(64)}`],
    [`t=${SECONDS},v1=${"0".repeat(63)}`],
    ["t=now,v1=abc"],
    [`t=${SECONDS}.5,v1=abc`],
    [`t=-1,v1=abc`],
    ["garbage"],
  ])("is not %j", (header) => {
    expect(verifyDelivery(SECRET, BODY, header, AT)).toBe(false);
  });
});
