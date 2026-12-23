import { describe, expect, it } from "vitest";
import { isRateLimitMsg } from "./failure";

describe("isRateLimitMsg", () => {
  it("knows the status 429 from other numbers with these digits", () => {
    for (const text of ["429 Too many requests", "(429)", "Reconnecting: 429", "status=429", "HTTP 429.", "error 429, retry"]) {
      expect(isRateLimitMsg(text), text).toBe(true);
    }
    for (const text of ["read 14290 bytes", "10:11:29.429Z panic", "10:11:29.429 panic", "10:11:29,429 ERROR", "used 429,120 tokens", "took 429.5s"]) {
      expect(isRateLimitMsg(text), text).toBe(false);
    }
  });
});
