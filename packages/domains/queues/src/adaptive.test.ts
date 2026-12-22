import { describe, expect, it } from "vitest";
import { applyCompletion, applyCongestion, classifyErrorSignal, currentLimit, isSlow, type LimitState } from "./adaptive";

const settings = { growAfterRuns: 3, shrinkFactor: 0.5, cooldownSec: 60 };
const T0 = Date.parse("2026-06-01T12:00:00.000Z");
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const state = (over: Partial<LimitState> = {}): LimitState => ({
  minConcurrency: 1,
  maxConcurrency: 8,
  cwnd: 4,
  ssthresh: 4,
  healthyStreak: 0,
  shrunkAt: null,
  lastSignal: null,
  ...over,
});
/** `count` good runs in a row, each while the queue was full. */
const goodRuns = (from: LimitState, count: number): LimitState =>
  Array.from({ length: count }).reduce<LimitState>((now) => applyCompletion(now, settings, { running: currentLimit(now), at: at(0) }), from);

describe("the limit of an adaptive queue", () => {
  it("grows with every good run until something was too much, and then by one after growAfterRuns", () => {
    expect(goodRuns(state({ cwnd: 1, ssthresh: 1 }), 3).cwnd).toBe(4);
    const shrunk = state({ shrunkAt: at(-90) });
    expect(goodRuns(shrunk, 2)).toMatchObject({ cwnd: 4, healthyStreak: 2 });
    expect(goodRuns(shrunk, 3)).toMatchObject({ cwnd: 5, healthyStreak: 0 });
    // Up to where it was brought down to, so many were fine.
    expect(goodRuns({ ...shrunk, cwnd: 1 }, 3).cwnd).toBe(4);
  });

  it("does not grow while the queue is not full", () => {
    const before = state({ cwnd: 4, ssthresh: 8 });
    expect(applyCompletion(before, settings, { running: 3, at: at(0) })).toBe(before);
  });

  it("shrinks by the factor, says why, and stays there for the cooldown", () => {
    const shrunk = applyCongestion(state(), settings, "rate_limit", { startedAt: at(0), at: at(10) });
    expect(shrunk).toMatchObject({ cwnd: 2, ssthresh: 2, shrunkAt: at(10), lastSignal: "rate_limit" });
    expect(applyCompletion(shrunk, settings, { running: 2, at: at(69) })).toBe(shrunk);
    expect(applyCompletion(shrunk, settings, { running: 2, at: at(70) }).healthyStreak).toBe(1);
  });

  // @spec INV-DISPATCH-034
  it("shrinks once for one burst: neither in the cooldown nor for a run that started before the last shrink", () => {
    const shrunk = applyCongestion(state({ cwnd: 8 }), settings, "rate_limit", { startedAt: at(0), at: at(10) });
    for (const later of [
      { startedAt: at(20), at: at(30) },
      { startedAt: at(0), at: at(500) },
      { startedAt: at(10), at: at(500) },
    ]) {
      expect(applyCongestion(shrunk, settings, "timeout", later)).toEqual(shrunk);
    }
    expect(applyCongestion(shrunk, settings, "timeout", { startedAt: at(11), at: at(70) })).toMatchObject({ cwnd: 2, lastSignal: "timeout" });
  });

  it("measures the cooldown with the present setting", () => {
    const shrunk = applyCongestion(state({ cwnd: 8 }), settings, "rate_limit", { startedAt: at(0), at: at(10) });
    const [longer, shorter] = [{ ...settings, cooldownSec: 600 }, { ...settings, cooldownSec: 1 }];
    expect(applyCongestion(shrunk, longer, "timeout", { startedAt: at(5), at: at(900) })).toEqual(shrunk);
    expect(applyCompletion(shrunk, longer, { running: 4, at: at(100) })).toBe(shrunk);
    expect(applyCongestion(shrunk, shorter, "timeout", { startedAt: at(11), at: at(12) }).cwnd).toBe(2);
    expect(applyCompletion(shrunk, shorter, { running: 4, at: at(12) }).healthyStreak).toBe(1);
  });

  it("starts the count of good runs again after a signal, even one that does not lower the limit", () => {
    const counting = goodRuns(state({ shrunkAt: at(-60) }), 2);
    expect(counting.healthyStreak).toBe(2);
    expect(applyCongestion(counting, settings, "timeout", { startedAt: at(-90), at: at(5) })).toMatchObject({ cwnd: 4, healthyStreak: 0 });
  });

  // @spec INV-DISPATCH-032
  it("stays within the minimum and maximum, whatever happens and however the bounds change", () => {
    const signals = ["rate_limit", "slow", "memory"] as const;
    for (const shrinkFactor of [0.1, 0.5, 0.9]) {
      let now = state({ cwnd: 40, ssthresh: 0 });
      for (let step = 0; step < 3000; step += 1) {
        // A fixed scramble of the step number, so that a failure can be repeated.
        const dice = (step * 7919 + 13) % 101;
        const time = { startedAt: at(step * 50), at: at(step * 50 + 40) };
        if (dice % 10 === 0) now = { ...now, minConcurrency: 1 + (dice % 3), maxConcurrency: 3 + (dice % 7) };
        else if (dice % 10 === 1) now = applyCongestion(now, { ...settings, shrinkFactor }, signals[dice % 3] ?? "slow", time);
        else now = applyCompletion(now, settings, { running: dice % 12, at: time.at });
        expect(currentLimit(now)).toBeGreaterThanOrEqual(now.minConcurrency);
        expect(currentLimit(now)).toBeLessThanOrEqual(now.maxConcurrency);
      }
    }
    expect(currentLimit({ minConcurrency: 0, maxConcurrency: 4, cwnd: 0 })).toBe(1);
  });
});

describe("isSlow", () => {
  it("needs the factor, something to compare with, and more than a second on top", () => {
    expect(isSlow({ tookMs: 30_000, usualMs: 10_000 }, 3)).toBe(true);
    expect(isSlow({ tookMs: 29_000, usualMs: 10_000 }, 3)).toBe(false);
    expect(isSlow({ tookMs: 900, usualMs: 10 }, 3)).toBe(false);
    expect(isSlow({ tookMs: 30_000, usualMs: 0 }, 3)).toBe(false);
    expect(isSlow({ tookMs: 30_000, usualMs: 10 }, 0)).toBe(false);
  });
});

describe("classifyErrorSignal", () => {
  it.each([
    ["provider_rate_limit_claude", "rate_limit"],
    ["elevenlabs_http_429", "rate_limit"],
    ["elevenlabs_http_503", "overload"],
    ["elevenlabs_http_504", "timeout"],
    ["elevenlabs_unreachable", "unreachable"],
    ["agent_timed_out", "timeout"],
    ["command_timeout", "timeout"],
    ["media_timeout", "timeout"],
    ["TimeoutError", "timeout"],
    ["command_exit_137", "memory"],
    ["gpu:out-of-memory", "memory"],
  ])("reads the signature %s as %s", (signature, signal) => {
    expect(classifyErrorSignal({ signature })).toBe(signal);
  });

  it.each([
    "below_pass_mark",
    "answer_does_not_fit",
    "agent_refused",
    "agent_signed_out",
    "workflow_not_loaded",
    "journal_unavailable",
    "elevenlabs_http_500",
    "command_exit_1",
    "voice_quota",
    "scene_429",
    "room_too_busy",
  ])("takes %s for a failure of the work", (signature) => {
    expect(classifyErrorSignal({ signature })).toBeUndefined();
  });

  it.each([
    ["render: Error: 429 Too Many Requests", "rate_limit"],
    ["curl: HTTP 503", "overload"],
    ['{"type":"overloaded_error"}', "overload"],
    ["FATAL ERROR: JavaScript heap out of memory", "memory"],
    ["torch.OutOfMemoryError: CUDA out of memory.", "memory"],
    ["connect ETIMEDOUT 10.0.0.1:443", "timeout"],
    ["connect ECONNREFUSED 127.0.0.1:22", "unreachable"],
    ["HTTP 408: no answer", "timeout"],
    ["HTTP 504: no answer", "timeout"],
    ["HTTP 522: no answer", "timeout"],
    ["HTTP 524: no answer", "timeout"],
    ["HTTP 502: no answer", "unreachable"],
  ])("reads what a program printed when its signature says nothing: %s", (message, signal) => {
    expect(classifyErrorSignal({ signature: "command_exit_1", message })).toBe(signal);
    expect(classifyErrorSignal({ message })).toBe(signal);
  });

  it("is not misled by the text the work was about, or by an id", () => {
    const text = "run_4290x429: busy bees killed by a timeout; our guide to rate limits, quotas and why servers get overloaded or run out of memory";
    expect(classifyErrorSignal({ signature: "command_exit_1", message: text })).toBeUndefined();
    // A signature that says what failed is believed, whatever its message quotes.
    expect(classifyErrorSignal({ signature: "answer_does_not_fit", message: "got: Error: 429 Too Many Requests" })).toBeUndefined();
  });
});
