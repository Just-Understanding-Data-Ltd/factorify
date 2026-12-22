import type { AgentProtocolKind } from "@tx-agent-kit/provider-registry/catalog";
import { Cause, Effect, Ref } from "effect";

export type { AgentProtocolKind };

export interface RegisteredAgentProvider {
  readonly slug: string;
  readonly name: string;
  readonly protocol: AgentProtocolKind;
  readonly accountEmail: string;
  readonly hostSlug: string;
  readonly defaultModel: string;
  readonly fallbackSlugs: ReadonlyArray<string>;
  readonly status: "online" | "rate-limited" | "disabled";
  readonly fiveHourRemainingPct: number | null;
  readonly weeklyRemainingPct: number | null;
  readonly reserveFloorPct: number;
}

export type AgentThreadEvent =
  | {
      readonly _tag: "TurnStarted";
      readonly threadId: string;
      readonly turnId: string;
      readonly providerSlug: string;
      readonly protocol: AgentProtocolKind;
      readonly model: string;
      readonly at: string;
    }
  | {
      readonly _tag: "TextDelta";
      readonly threadId: string;
      readonly delta: string;
    }
  | {
      readonly _tag: "ToolCalled";
      readonly threadId: string;
      readonly toolName: string;
      readonly inputJson: string;
    }
  | {
      readonly _tag: "ToolResult";
      readonly threadId: string;
      readonly toolName: string;
      readonly ok: boolean;
      readonly summary: string;
    }
  | {
      readonly _tag: "StructuredOutput";
      readonly threadId: string;
      readonly dataJson: string;
    }
  | {
      readonly _tag: "RateLimited";
      readonly threadId: string;
      readonly providerSlug: string;
      readonly retryAfterSec: number | null;
    }
  | {
      readonly _tag: "TurnCompleted";
      readonly threadId: string;
      readonly providerSlug: string;
      readonly model: string;
      readonly numTurns: number;
      readonly inputTokens: number;
      readonly outputTokens: number;
    }
  | {
      readonly _tag: "TurnFailed";
      readonly threadId: string;
      readonly providerSlug: string;
      readonly reason: string;
      readonly retryable: boolean;
    };

export interface TurnRequest {
  readonly threadId: string;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly workspaceDir?: string;
  readonly jsonSchemaStr?: string;
  readonly model?: string;
}

export interface TurnResponse {
  readonly threadId: string;
  readonly providerSlug: string;
  readonly protocol: AgentProtocolKind;
  readonly model: string;
  readonly text: string;
  readonly structuredJson: string | null;
  readonly numTurns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly events: ReadonlyArray<AgentThreadEvent>;
}

export class AgentProtocolError {
  readonly _tag = "AgentProtocolError";
  constructor(
    readonly providerSlug: string,
    /** Undefined when the provider is not a registered one. */
    readonly protocol: AgentProtocolKind | undefined,
    readonly retryable: boolean,
    readonly rateLimited: boolean,
    readonly message: string,
  ) {}
}

export interface AgentProtocolAdapter {
  readonly protocol: AgentProtocolKind;
  readonly sendTurn: (
    provider: RegisteredAgentProvider,
    req: TurnRequest,
  ) => Effect.Effect<TurnResponse, AgentProtocolError>;
}

/** Hard invariant: OAuth agent adapters must never launch with Anthropic API key env vars set. */
export const assertNoAnthropicApiKey = (
  env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<void, AgentProtocolError> => {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) {
    return Effect.fail(
      new AgentProtocolError(
        "oauth-guard",
        "claude-agent-rpc",
        false,
        false,
        "Refused to run OAuth agent with ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN set",
      ),
    );
  }
  return Effect.void;
};

export const isProviderEligible = (p: RegisteredAgentProvider): boolean => {
  if (p.status !== "online") return false;
  if (
    p.fiveHourRemainingPct !== null &&
    p.fiveHourRemainingPct <= p.reserveFloorPct
  ) {
    return false;
  }
  if (
    p.weeklyRemainingPct !== null &&
    p.weeklyRemainingPct <= p.reserveFloorPct
  ) {
    return false;
  }
  return true;
};

export interface StandardizedAgentClient {
  readonly sendTurnWithFailover: (
    primarySlug: string,
    req: TurnRequest,
  ) => Effect.Effect<TurnResponse, AgentProtocolError>;
  readonly threadEvents: (
    threadId: string,
  ) => Effect.Effect<ReadonlyArray<AgentThreadEvent>>;
  readonly listProviders: Effect.Effect<ReadonlyArray<RegisteredAgentProvider>>;
}

/**
 * Standardized Client-to-Agent router supporting all 4 OAuth protocols
 * (`acp`, `claude-agent-rpc`, `codex-app-server`, `pi-rpc`) + `openai-compat`,
 * enforcing reserve floors and automatic cross-provider thread failover.
 */
export const makeStandardizedAgentClient = (params: {
  readonly providers: ReadonlyArray<RegisteredAgentProvider>;
  readonly adapters: Readonly<Partial<Record<AgentProtocolKind, AgentProtocolAdapter>>>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Effect.Effect<StandardizedAgentClient> =>
  Effect.gen(function* () {
    const providersRef = yield* Ref.make<ReadonlyArray<RegisteredAgentProvider>>(
      params.providers,
    );
    const threadsRef = yield* Ref.make<
      ReadonlyMap<string, ReadonlyArray<AgentThreadEvent>>
    >(new Map());

    const appendEvents = (
      threadId: string,
      nextEvents: ReadonlyArray<AgentThreadEvent>,
    ) =>
      Ref.update(threadsRef, (m) => {
        const copy = new Map(m);
        copy.set(threadId, [...(copy.get(threadId) ?? []), ...nextEvents]);
        return copy;
      });

    return {
      listProviders: Ref.get(providersRef),
      threadEvents: (threadId) =>
        Ref.get(threadsRef).pipe(Effect.map((m) => m.get(threadId) ?? [])),
      sendTurnWithFailover: (primarySlug, req) =>
        Effect.gen(function* () {
          yield* assertNoAnthropicApiKey(params.env ?? {});
          const all = yield* Ref.get(providersRef);
          const bySlug = new Map(all.map((p) => [p.slug, p]));
          const primary = bySlug.get(primarySlug);
          if (!primary) {
            return yield* Effect.fail(
              new AgentProtocolError(
                primarySlug,
                undefined,
                false,
                false,
                `Unknown agent provider "${primarySlug}"`,
              ),
            );
          }

          const chain: Array<RegisteredAgentProvider> = [primary];
          const seen = new Set<string>([primary.slug]);
          for (const fb of primary.fallbackSlugs) {
            const p = bySlug.get(fb);
            if (p && !seen.has(p.slug)) {
              seen.add(p.slug);
              chain.push(p);
            }
          }

          let lastErr: AgentProtocolError | null = null;
          for (const candidate of chain) {
            if (!isProviderEligible(candidate)) {
              lastErr = new AgentProtocolError(
                candidate.slug,
                candidate.protocol,
                true,
                true,
                `Provider "${candidate.slug}" skipped (status=${candidate.status} or below reserve floor ${candidate.reserveFloorPct}%)`,
              );
              continue;
            }
            const adapter = params.adapters[candidate.protocol];
            if (!adapter) {
              lastErr = new AgentProtocolError(
                candidate.slug,
                candidate.protocol,
                false,
                false,
                `No protocol adapter registered for "${candidate.protocol}"`,
              );
              continue;
            }
            const exit = yield* Effect.exit(adapter.sendTurn(candidate, req));
            if (exit._tag === "Success") {
              yield* appendEvents(req.threadId, exit.value.events);
              return exit.value;
            }
            const squashed = Cause.squash(exit.cause);
            const err =
              squashed instanceof AgentProtocolError
                ? squashed
                : new AgentProtocolError(
                    candidate.slug,
                    candidate.protocol,
                    false,
                    false,
                    String(squashed),
                  );
            lastErr = err;
            if (err.rateLimited) {
              yield* Ref.update(providersRef, (list) =>
                list.map((p) =>
                  p.slug === candidate.slug
                    ? { ...p, status: "rate-limited" as const }
                    : p,
                ),
              );
              yield* appendEvents(req.threadId, [
                {
                  _tag: "RateLimited",
                  threadId: req.threadId,
                  providerSlug: candidate.slug,
                  retryAfterSec: null,
                },
              ]);
              continue;
            }
            if (!err.retryable) break;
          }
          return yield* Effect.fail(
            lastErr ??
              new AgentProtocolError(
                primarySlug,
                primary.protocol,
                false,
                false,
                "All providers exhausted",
              ),
          );
        }),
    };
  });
