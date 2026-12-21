import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  applyCompletion,
  applyCongestion,
  classifyErrorSignal,
  defaultAdaptiveConfig,
  initialCongestionState,
  makeAdaptiveLimiter,
} from "./adaptive";

describe("TCP Adaptive Backpressure (AIMD + RTT Gradient)", () => {
  it("ramps cwnd during slow start and additive increase up to maxConcurrency", () => {
    const cfg = defaultAdaptiveConfig({
      minConcurrency: 1,
      maxConcurrency: 5,
      initialConcurrency: 1,
      increaseEveryN: 3,
      cooldownMs: 1000,
    });
    let st = initialCongestionState(cfg);
    // Slow start increases every 2 clean completions while cwnd < ssthresh
    st = applyCompletion(st, cfg, 100, 100);
    st = applyCompletion(st, cfg, 105, 200);
    expect(st.cwnd).toBe(2);
    st = applyCompletion(st, cfg, 100, 300);
    st = applyCompletion(st, cfg, 102, 400);
    expect(st.cwnd).toBe(3);
  });

  it("halves cwnd immediately on congestion signal and respects cooldown", () => {
    const cfg = defaultAdaptiveConfig({
      minConcurrency: 1,
      maxConcurrency: 8,
      initialConcurrency: 6,
      decreaseFactor: 0.5,
      cooldownMs: 10_000,
    });
    let st = initialCongestionState(cfg);
    st = applyCongestion(st, cfg, "rate_limit", 1000);
    expect(st.cwnd).toBe(3);
    expect(st.ssthresh).toBe(3);
    expect(st.lastSignal).toBe("rate_limit");
    // Completions during cooldown do not bump cwnd
    st = applyCompletion(st, cfg, 100, 2000);
    st = applyCompletion(st, cfg, 100, 3000);
    st = applyCompletion(st, cfg, 100, 4000);
    expect(st.cwnd).toBe(3);
  });

  it("detects latency gradient spike (RTT > rttMin * 1.6) and backs off", () => {
    const cfg = defaultAdaptiveConfig({
      minConcurrency: 1,
      maxConcurrency: 6,
      initialConcurrency: 4,
      rttGradientThreshold: 1.6,
      cooldownMs: 5000,
    });
    let st = initialCongestionState(cfg);
    st = applyCompletion(st, cfg, 100, 100);
    st = applyCompletion(st, cfg, 100, 200);
    // Sudden RTT spike drags EWMA above 160ms
    st = applyCompletion(st, cfg, 400, 300);
    expect(st.lastSignal).toBe("rtt_spike");
    expect(st.cwnd).toBe(2);
  });

  it("classifies 429, 503 resource_safety, OOM, timeout, and offline errors", () => {
    expect(classifyErrorSignal("HTTP 429 Too Many Requests")).toBe("rate_limit");
    expect(classifyErrorSignal("503 resource_safety backpressure")).toBe("resource_safety");
    expect(classifyErrorSignal("process killed: Out of Memory")).toBe("memory_pressure");
    expect(classifyErrorSignal("command timed out after 300s")).toBe("timeout");
    expect(classifyErrorSignal("ECONNREFUSED laptop:22")).toBe("host_offline");
  });

  it("gates Effect fibers via withPermit and shrinks cwnd on rate-limit failure", async () => {
    let now = 1000;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const limiter = yield* makeAdaptiveLimiter(
          { minConcurrency: 1, maxConcurrency: 4, initialConcurrency: 4, cooldownMs: 5000 },
          () => {
            now += 50;
            return now;
          },
        );
        yield* limiter.withPermit(Effect.succeed("ok"));
        yield* Effect.exit(
          limiter.withPermit(Effect.fail("HTTP 429 quota exhausted")),
        );
        return yield* limiter.snapshot;
      }),
    );
    expect(result.cwnd).toBe(2);
    expect(result.lastSignal).toBe("rate_limit");
    expect(result.inFlight).toBe(0);
  });
});
