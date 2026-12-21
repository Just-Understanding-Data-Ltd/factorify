import { Deferred, Effect, Ref } from "effect";

export type CongestionSignal =
  | "none"
  | "rate_limit"
  | "resource_safety"
  | "memory_pressure"
  | "timeout"
  | "rtt_spike"
  | "host_offline";

export interface AdaptiveConfig {
  readonly minConcurrency: number;
  readonly maxConcurrency: number;
  readonly initialConcurrency: number;
  readonly rttGradientThreshold: number;
  readonly decreaseFactor: number;
  readonly increaseEveryN: number;
  readonly cooldownMs: number;
}

export interface CongestionState {
  readonly cwnd: number;
  readonly ssthresh: number;
  readonly inFlight: number;
  readonly rttMinMs: number | null;
  readonly rttEwmaMs: number | null;
  readonly healthyStreak: number;
  readonly cooldownUntilMs: number;
  readonly lastSignal: CongestionSignal;
  readonly totalCompleted: number;
  readonly totalCongestions: number;
}

export const defaultAdaptiveConfig = (
  overrides: Partial<AdaptiveConfig> = {},
): AdaptiveConfig => {
  const minConcurrency = Math.max(0, overrides.minConcurrency ?? 1);
  const maxConcurrency = Math.max(minConcurrency, overrides.maxConcurrency ?? 4);
  const initialConcurrency = Math.min(
    maxConcurrency,
    Math.max(minConcurrency, overrides.initialConcurrency ?? Math.min(2, maxConcurrency)),
  );
  return {
    minConcurrency,
    maxConcurrency,
    initialConcurrency,
    rttGradientThreshold: overrides.rttGradientThreshold ?? 1.6,
    decreaseFactor: overrides.decreaseFactor ?? 0.5,
    increaseEveryN: Math.max(1, overrides.increaseEveryN ?? 3),
    cooldownMs: Math.max(0, overrides.cooldownMs ?? 15_000),
  };
};

export const initialCongestionState = (
  config: AdaptiveConfig,
): CongestionState => ({
  cwnd: config.initialConcurrency,
  ssthresh: config.maxConcurrency,
  inFlight: 0,
  rttMinMs: null,
  rttEwmaMs: null,
  healthyStreak: 0,
  cooldownUntilMs: 0,
  lastSignal: "none",
  totalCompleted: 0,
  totalCongestions: 0,
});

export const applyCongestion = (
  state: CongestionState,
  config: AdaptiveConfig,
  signal: Exclude<CongestionSignal, "none">,
  nowMs: number,
): CongestionState => {
  const reduced = Math.max(
    config.minConcurrency,
    Math.floor(state.cwnd * config.decreaseFactor),
  );
  return {
    ...state,
    cwnd: reduced,
    ssthresh: Math.max(config.minConcurrency, reduced),
    healthyStreak: 0,
    cooldownUntilMs: nowMs + config.cooldownMs,
    lastSignal: signal,
    totalCongestions: state.totalCongestions + 1,
  };
};

export const applyCompletion = (
  state: CongestionState,
  config: AdaptiveConfig,
  rttMs: number,
  nowMs: number,
): CongestionState => {
  const safeRtt = Math.max(1, Math.round(rttMs));
  const rttMinMs =
    state.rttMinMs === null ? safeRtt : Math.min(state.rttMinMs, safeRtt);
  const rttEwmaMs =
    state.rttEwmaMs === null
      ? safeRtt
      : Math.round(state.rttEwmaMs * 0.7 + safeRtt * 0.3);

  // Latency-gradient congestion detection (Vegas/Gradient2 style)
  if (
    state.totalCompleted >= 2 &&
    rttEwmaMs > rttMinMs * config.rttGradientThreshold &&
    nowMs >= state.cooldownUntilMs
  ) {
    const backed = applyCongestion(
      { ...state, rttMinMs, rttEwmaMs, totalCompleted: state.totalCompleted + 1 },
      config,
      "rtt_spike",
      nowMs,
    );
    return backed;
  }

  const nextCompleted = state.totalCompleted + 1;
  if (nowMs < state.cooldownUntilMs) {
    return {
      ...state,
      rttMinMs,
      rttEwmaMs,
      totalCompleted: nextCompleted,
    };
  }

  const nextStreak = state.healthyStreak + 1;
  const inSlowStart = state.cwnd < state.ssthresh;
  const threshold = inSlowStart ? Math.min(2, config.increaseEveryN) : config.increaseEveryN;

  if (nextStreak >= threshold && state.cwnd < config.maxConcurrency) {
    return {
      ...state,
      cwnd: Math.min(config.maxConcurrency, state.cwnd + 1),
      rttMinMs,
      rttEwmaMs,
      healthyStreak: 0,
      lastSignal: "none",
      totalCompleted: nextCompleted,
    };
  }

  return {
    ...state,
    rttMinMs,
    rttEwmaMs,
    healthyStreak: nextStreak,
    totalCompleted: nextCompleted,
  };
};

export const classifyErrorSignal = (message: string): CongestionSignal | null => {
  const m = message.toLowerCase();
  if (/429|rate.?limit|quota|exhausted|too many requests|hit your limit/.test(m)) {
    return "rate_limit";
  }
  if (/503|resource_safety|overloaded|busy/.test(m)) {
    return "resource_safety";
  }
  if (/oom|out of memory|memory pressure|swap|killed/.test(m)) {
    return "memory_pressure";
  }
  if (/timeout|timed out|etimedout/.test(m)) {
    return "timeout";
  }
  if (/econnrefused|ehostunreach|offline|unreachable|ssh.*closed/.test(m)) {
    return "host_offline";
  }
  return null;
};

export interface AdaptiveLimiter {
  readonly config: AdaptiveConfig;
  readonly snapshot: Effect.Effect<CongestionState>;
  readonly signalCongestion: (
    signal: Exclude<CongestionSignal, "none">,
  ) => Effect.Effect<CongestionState>;
  readonly setBounds: (bounds: {
    readonly minConcurrency: number;
    readonly maxConcurrency: number;
  }) => Effect.Effect<CongestionState>;
  readonly withPermit: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    classifyError?: (err: E) => CongestionSignal | null,
  ) => Effect.Effect<A, E, R>;
}

interface LimiterInternal {
  readonly config: AdaptiveConfig;
  readonly state: CongestionState;
  readonly waiters: ReadonlyArray<Deferred.Deferred<void>>;
}

export const makeAdaptiveLimiter = (
  rawConfig: Partial<AdaptiveConfig> = {},
  clock: () => number = () => Date.now(),
): Effect.Effect<AdaptiveLimiter> =>
  Effect.gen(function* () {
    const cfg = defaultAdaptiveConfig(rawConfig);
    const ref = yield* Ref.make<LimiterInternal>({
      config: cfg,
      state: initialCongestionState(cfg),
      waiters: [],
    });

    const wakeEligible = Effect.gen(function* () {
      const toWake = yield* Ref.modify(
        ref,
        (cur): readonly [ReadonlyArray<Deferred.Deferred<void>>, LimiterInternal] => {
          const available = Math.max(0, cur.state.cwnd - cur.state.inFlight);
          if (available <= 0 || cur.waiters.length === 0) {
            return [[], cur];
          }
          const count = Math.min(available, cur.waiters.length);
          const granted = cur.waiters.slice(0, count);
          const rest = cur.waiters.slice(count);
          return [
            granted,
            {
              ...cur,
              state: { ...cur.state, inFlight: cur.state.inFlight + count },
              waiters: rest,
            },
          ];
        },
      );
      for (const d of toWake) {
        yield* Deferred.succeed(d, undefined);
      }
    });

    const acquire = Effect.gen(function* () {
      const maybeWait = yield* Ref.modify(
        ref,
        (cur): readonly [Deferred.Deferred<void> | null, LimiterInternal] => {
          if (cur.state.inFlight < cur.state.cwnd) {
            return [null, { ...cur, state: { ...cur.state, inFlight: cur.state.inFlight + 1 } }];
          }
          const d = Deferred.makeUnsafe<void>();
          return [d, { ...cur, waiters: [...cur.waiters, d] }];
        },
      );
      if (maybeWait !== null) {
        yield* Deferred.await(maybeWait);
      }
    });

    const releaseOk = (rttMs: number) =>
      Effect.gen(function* () {
        const nowMs = clock();
        yield* Ref.update(ref, (cur) => ({
          ...cur,
          state: applyCompletion(
            { ...cur.state, inFlight: Math.max(0, cur.state.inFlight - 1) },
            cur.config,
            rttMs,
            nowMs,
          ),
        }));
        yield* wakeEligible;
      });

    const releaseErr = (signal: CongestionSignal | null) =>
      Effect.gen(function* () {
        const nowMs = clock();
        yield* Ref.update(ref, (cur) => {
          const dec = {
            ...cur.state,
            inFlight: Math.max(0, cur.state.inFlight - 1),
          };
          return {
            ...cur,
            state:
              signal && signal !== "none"
                ? applyCongestion(dec, cur.config, signal, nowMs)
                : dec,
          };
        });
        yield* wakeEligible;
      });

    return {
      config: cfg,
      snapshot: Ref.get(ref).pipe(Effect.map((v) => v.state)),
      signalCongestion: (signal) =>
        Effect.gen(function* () {
          const nowMs = clock();
          const next = yield* Ref.modify(ref, (cur) => {
            const st = applyCongestion(cur.state, cur.config, signal, nowMs);
            return [st, { ...cur, state: st }] as const;
          });
          return next;
        }),
      setBounds: ({ minConcurrency, maxConcurrency }) =>
        Effect.gen(function* () {
          const minC = Math.max(0, minConcurrency);
          const maxC = Math.max(minC, maxConcurrency);
          const next = yield* Ref.modify(ref, (cur) => {
            const nextCfg = { ...cur.config, minConcurrency: minC, maxConcurrency: maxC };
            const cwnd = Math.min(maxC, Math.max(minC, cur.state.cwnd));
            const st = { ...cur.state, cwnd, ssthresh: Math.min(maxC, cur.state.ssthresh) };
            return [st, { ...cur, config: nextCfg, state: st }] as const;
          });
          yield* wakeEligible;
          return next;
        }),
      withPermit: (effect, classifyError) =>
        Effect.gen(function* () {
          yield* acquire;
          const started = clock();
          const exit = yield* Effect.exit(effect);
          const elapsed = Math.max(1, clock() - started);
          if (exit._tag === "Success") {
            yield* releaseOk(elapsed);
            return exit.value;
          }
          const failure = exit.cause;
          let signal: CongestionSignal | null = null;
          if (classifyError) {
            const pretty = String(failure);
            signal = classifyErrorSignal(pretty);
          } else {
            signal = classifyErrorSignal(String(failure));
          }
          yield* releaseErr(signal);
          return yield* Effect.failCause(failure);
        }),
    };
  });
