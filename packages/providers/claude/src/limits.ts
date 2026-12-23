/** What Claude Code says is left of a subscription. Its SDK calls the answer experimental, so every part of it may be missing or odd. */
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { lenient, limitsFrom, type ProviderLimit } from "@factorify/provider-core";
import { Option, Schema } from "effect";

const FIVE_HOURS = 300;
const WEEK = 10_080;

const Used = { utilization: Schema.NullOr(Schema.Finite), resets_at: lenient(Schema.NullOr(Schema.String)) };
const used = lenient(Schema.NullOr(Schema.Struct(Used)));
const decodeUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    rate_limits_available: Schema.Boolean,
    rate_limits: lenient(
      Schema.NullOr(Schema.Struct({ five_hour: used, seven_day: used, seven_day_opus: used, seven_day_sonnet: used, model_scoped: lenient(Schema.Array(Schema.Json)) })),
    ),
  }),
);
const decodeScoped = Schema.decodeUnknownOption(Schema.Struct({ ...Used, display_name: Schema.String }));

/** Empty for a sign-in without limits, such as that of a cloud platform. None when it does not say. */
export const readLimits = (answer: SDKControlGetUsageResponse): Option.Option<ReadonlyArray<ProviderLimit>> =>
  Option.flatMap(decodeUsage(answer), ({ rate_limits_available, rate_limits }) => {
    if (!rate_limits_available) return Option.some([]);
    const { five_hour, seven_day, seven_day_opus, seven_day_sonnet, model_scoped = [] } = rate_limits ?? {};
    const scoped = model_scoped.flatMap((row) => Option.toArray(decodeScoped(row)));
    const older = [
      { display_name: "Opus", ...seven_day_opus },
      { display_name: "Sonnet", ...seven_day_sonnet },
    ].filter(({ display_name }) => !scoped.some((row) => row.display_name === display_name));
    const limits = limitsFrom([
      { periodMinutes: FIVE_HOURS, usedPct: five_hour?.utilization, resetsAt: five_hour?.resets_at },
      { periodMinutes: WEEK, usedPct: seven_day?.utilization, resetsAt: seven_day?.resets_at },
      ...[...scoped, ...older].map(({ display_name: label, utilization, resets_at }) => ({
        periodMinutes: WEEK,
        usedPct: utilization,
        resetsAt: resets_at,
        models: { label, words: [label] },
      })),
    ]);
    return limits.length > 0 ? Option.some(limits) : Option.none();
  });
