import { describe, expect, it } from "vitest";
import { retryDelaySec, type RetryPolicy } from "./retry-policy";

const policy: RetryPolicy = { initialIntervalSec: 30, backoffCoefficient: 2, maxIntervalSec: 600, maxAttempts: 5 };

describe("retryDelaySec", () => {
  // @spec INV-DISPATCH-010
  it("waits the initial interval after the first attempt and multiplies it by the coefficient after each later one", () => {
    expect([1, 2, 3, 4, 5].map((attempts) => retryDelaySec(attempts, policy))).toEqual([30, 60, 120, 240, 480]);
  });

  // @spec INV-DISPATCH-010
  it("never waits longer than the maximum interval", () => {
    expect(retryDelaySec(6, policy)).toBe(600);
    expect(retryDelaySec(40, policy)).toBe(600);
  });

  it("treats a run that has not been claimed yet like its first attempt", () => {
    expect(retryDelaySec(0, policy)).toBe(30);
  });
});
