/** What `agy usage --json` says is left of a subscription. Each family of models has limits of its own. */
import { lenient, limitsFrom, type ProviderLimit } from "@factorify/provider-core";
import { Option, Schema } from "effect";

const PERIOD_MINUTES: Readonly<Record<string, number>> = { "5h": 300, weekly: 10_080 };

const decodeUsage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ status: Schema.Literal("SUCCESS"), command: Schema.Struct({ data: Schema.Struct({ groups: Schema.Array(Schema.Json) }) }) }),
  ),
);
const decodeGroup = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String, buckets: Schema.Array(Schema.Json) }));
const decodeBucket = Schema.decodeUnknownOption(Schema.Struct({ window: Schema.String, remaining_fraction: Schema.Finite, reset_time: lenient(Schema.String) }));

/** The models of a group by its name: "Claude and GPT models". */
const modelsOf = (name: string): NonNullable<ProviderLimit["models"]> => {
  const label = name.replace(/\s*\bmodels?$/i, "");
  const words = (label.toLowerCase().match(/[a-z0-9.]+/g) ?? []).filter((word) => word !== "and");
  // Without a model in its settings, agy takes one of Google's.
  return { label, words, ...(words.includes("gemini") ? { isUsual: true } : {}) };
};

/** Undefined when it told of none that can be read. */
export const readLimits = (stdout: string): ReadonlyArray<ProviderLimit> | undefined => {
  const groups = Option.match(decodeUsage(stdout), { onNone: () => [], onSome: ({ command }) => command.data.groups });
  const limits = limitsFrom(
    groups
      .flatMap((group) => Option.toArray(decodeGroup(group)))
      .flatMap(({ name, buckets }) =>
        buckets
          .flatMap((bucket) => Option.toArray(decodeBucket(bucket)))
          .map((bucket) => ({
            periodMinutes: PERIOD_MINUTES[bucket.window],
            usedPct: 100 * (1 - bucket.remaining_fraction),
            resetsAt: bucket.reset_time,
            models: modelsOf(name),
          })),
      ),
  );
  return limits.length > 0 ? limits : undefined;
};
