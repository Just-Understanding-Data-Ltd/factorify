import { Effect, Ref } from "effect";
import {
  type AdaptiveConfig,
  type AdaptiveLimiter,
  type CongestionSignal,
  type CongestionState,
  makeAdaptiveLimiter,
} from "@tx-agent-kit/queues";

export type HostStatus = "online" | "degraded" | "offline" | "draining";
export type JobPriority = "high" | "normal" | "low";

export interface PoolHostInput {
  readonly slug: string;
  readonly name: string;
  readonly sshTarget: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly adaptive: Partial<AdaptiveConfig>;
  readonly status?: HostStatus;
}

export interface PoolHostSnapshot {
  readonly slug: string;
  readonly name: string;
  readonly sshTarget: string;
  readonly status: HostStatus;
  readonly capabilities: ReadonlyArray<string>;
  readonly congestion: CongestionState;
}

interface LiveHost {
  readonly slug: string;
  readonly name: string;
  readonly sshTarget: string;
  readonly capabilities: ReadonlySet<string>;
  readonly limiter: AdaptiveLimiter;
  readonly status: HostStatus;
}

export class NoAvailableHostError {
  readonly _tag = "NoAvailableHostError";
  constructor(
    readonly capability: string,
    readonly message: string,
  ) {}
}

export interface HostPool {
  readonly snapshots: Effect.Effect<ReadonlyArray<PoolHostSnapshot>>;
  readonly registerHost: (host: PoolHostInput) => Effect.Effect<PoolHostSnapshot>;
  readonly drainHost: (slug: string) => Effect.Effect<boolean>;
  readonly deregisterHost: (slug: string) => Effect.Effect<boolean>;
  readonly setStatus: (
    slug: string,
    status: HostStatus,
  ) => Effect.Effect<void>;
  readonly dispatch: <A, E, R>(
    capability: string,
    runOnHost: (host: PoolHostSnapshot) => Effect.Effect<A, E, R>,
    opts?: {
      readonly classifyError?: (err: E) => CongestionSignal | null;
      readonly failover?: boolean;
    },
  ) => Effect.Effect<
    { readonly hostSlug: string; readonly value: A },
    E | NoAvailableHostError,
    R
  >;
}

export const makeHostPool = (
  hostsInput: ReadonlyArray<PoolHostInput>,
  clock: () => number = () => Date.now(),
): Effect.Effect<HostPool> =>
  Effect.gen(function* () {
    const initial: Array<LiveHost> = [];
    for (const h of hostsInput) {
      const limiter = yield* makeAdaptiveLimiter(h.adaptive, clock);
      initial.push({
        slug: h.slug,
        name: h.name,
        sshTarget: h.sshTarget,
        capabilities: new Set(h.capabilities),
        limiter,
        status: h.status ?? "online",
      });
    }
    const hostsRef = yield* Ref.make<ReadonlyArray<LiveHost>>(initial);

    const snapshotOf = (h: LiveHost): Effect.Effect<PoolHostSnapshot> =>
      h.limiter.snapshot.pipe(
        Effect.map((congestion) => ({
          slug: h.slug,
          name: h.name,
          sshTarget: h.sshTarget,
          status: h.status,
          capabilities: [...h.capabilities],
          congestion,
        })),
      );

    const pickHost = (
      capability: string,
      exclude: ReadonlySet<string>,
    ): Effect.Effect<LiveHost | null> =>
      Effect.gen(function* () {
        const hosts = yield* Ref.get(hostsRef);
        const candidates = hosts.filter(
          (h) =>
            h.status === "online" &&
            !exclude.has(h.slug) &&
            h.capabilities.has(capability),
        );
        if (candidates.length === 0) return null;
        let best: LiveHost | null = null;
        let bestScore = -Infinity;
        for (const c of candidates) {
          const st = yield* c.limiter.snapshot;
          const freeSlots = st.cwnd - st.inFlight;
          const rttPenalty = st.rttEwmaMs ? st.rttEwmaMs / 1000 : 0;
          const score = freeSlots * 100 - rttPenalty;
          if (score > bestScore) {
            bestScore = score;
            best = c;
          }
        }
        return best;
      });

    return {
      snapshots: Effect.gen(function* () {
        const hosts = yield* Ref.get(hostsRef);
        return yield* Effect.forEach(hosts, snapshotOf);
      }),
      registerHost: (h) =>
        Effect.gen(function* () {
          const limiter = yield* makeAdaptiveLimiter(h.adaptive, clock);
          const entry: LiveHost = {
            slug: h.slug,
            name: h.name,
            sshTarget: h.sshTarget,
            capabilities: new Set(h.capabilities),
            limiter,
            status: h.status ?? "online",
          };
          yield* Ref.update(hostsRef, (list) => [
            ...list.filter((x) => x.slug !== h.slug),
            entry,
          ]);
          return yield* snapshotOf(entry);
        }),
      drainHost: (slug) =>
        Ref.modify(hostsRef, (list) => {
          const found = list.some((h) => h.slug === slug);
          return [
            found,
            list.map((h) =>
              h.slug === slug ? { ...h, status: "draining" as const } : h,
            ),
          ] as const;
        }),
      deregisterHost: (slug) =>
        Ref.modify(hostsRef, (list) => {
          const next = list.filter((h) => h.slug !== slug);
          return [next.length !== list.length, next] as const;
        }),
      setStatus: (slug, status) =>
        Ref.update(hostsRef, (list) =>
          list.map((h) => (h.slug === slug ? { ...h, status } : h)),
        ),
      dispatch: (capability, runOnHost, opts) =>
        Effect.gen(function* () {
          const tried = new Set<string>();
          const allowFailover = opts?.failover ?? true;
          while (true) {
            const chosen = yield* pickHost(capability, tried);
            if (!chosen) {
              return yield* Effect.fail(
                new NoAvailableHostError(
                  capability,
                  `No online host available for capability "${capability}" (tried: ${[...tried].join(", ") || "none"})`,
                ),
              );
            }
            tried.add(chosen.slug);
            const snap = yield* snapshotOf(chosen);
            const exit = yield* Effect.exit(
              chosen.limiter.withPermit(runOnHost(snap), opts?.classifyError),
            );
            if (exit._tag === "Success") {
              return { hostSlug: chosen.slug, value: exit.value };
            }
            const errStr = String(exit.cause).toLowerCase();
            const isHostDown =
              /econnrefused|ehostunreach|offline|unreachable|ssh.*closed/.test(
                errStr,
              );
            if (isHostDown) {
              yield* Ref.update(hostsRef, (list) =>
                list.map((h) =>
                  h.slug === chosen.slug ? { ...h, status: "offline" } : h,
                ),
              );
              if (allowFailover) continue;
            }
            return yield* Effect.failCause(exit.cause);
          }
        }),
    };
  });
