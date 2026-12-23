import { limitsFrom, type ProviderLimit } from "@factorify/provider-core";
import { Option, type Schema } from "effect";
import { decodeRateLimits } from "./protocol";

/** What Codex calls the limits of a ChatGPT plan. Those under another id are for one model alone. */
const PLAN = "codex";

/** What is left of the plan; nothing when Codex does not say. What may be spent beyond the plan is no part of it. */
export const readLimits = (answer: Schema.Json): Option.Option<ReadonlyArray<ProviderLimit>> =>
  decodeRateLimits(answer).pipe(
    Option.map(({ rateLimits, rateLimitsByLimitId }) => {
      const { limitId, primary, secondary } = rateLimitsByLimitId?.[PLAN] ?? rateLimits ?? {};
      if ((limitId ?? PLAN) !== PLAN) return [];
      return limitsFrom(
        [primary, secondary].flatMap((window) =>
          window ? [{ periodMinutes: window.windowDurationMins, usedPct: window.usedPercent, resetsAt: window.resetsAt && window.resetsAt * 1000 }] : [],
        ),
      );
    }),
    Option.filter((limits) => limits.length > 0),
  );
