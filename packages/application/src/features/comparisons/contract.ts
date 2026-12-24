import { Schema } from "effect";
import { ComparisonSchema, ContestSchema, PreferenceSchema, RemarksSchema } from "@factorify/sdk/protocol";
import { contract, QueryText, WRITE, WRITE_IDEMPOTENT } from "../../platform/contract";

const ComparisonIdInput = Schema.Struct({ comparisonId: Schema.String });
const ComparisonOutput = Schema.toType(ComparisonSchema);

export const openComparison = contract({
  id: "comparisons.open",
  summary: "Put two results of a factory side by side for a person to compare without being told which is which, or find where they are already and wait for an answer.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/comparisons",
    status: ({ created }: { readonly created: boolean }) => (created ? 201 : 200),
    otherStatuses: { 201: "The two are side by side for the first time", 409: "One of the runs has nothing to compare yet" },
  },
  input: Schema.Struct({ runId: Schema.String, withRunId: Schema.String }),
  output: Schema.Struct({ ok: Schema.Literal(true), comparisonId: Schema.String, created: Schema.Boolean }),
  effects: WRITE_IDEMPOTENT,
});

export const getComparison = contract({
  id: "comparisons.get",
  summary: "Read two results side by side: their files and what they were asked for, and once somebody has answered also which is which, what each was made with and what was said.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/comparisons/:comparisonId", otherStatuses: { 409: "Nobody has answered, and one of the two has gone on since they were put side by side" } },
  input: ComparisonIdInput,
  output: ComparisonOutput,
});

export const answerComparison = contract({
  id: "comparisons.answer",
  summary: "Say which of two results is better, a or b, or that they are the same, with a note, tags and fields of your own for each. It is kept with both runs and decides about neither.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/comparisons/:comparisonId/answer",
    otherStatuses: { 409: "Somebody has answered already, or one of the two has gone on since they were put side by side" },
  },
  input: Schema.Struct({
    better: PreferenceSchema,
    a: Schema.optional(RemarksSchema),
    b: Schema.optional(RemarksSchema),
    reviewer: Schema.String,
    ...ComparisonIdInput.fields,
  }),
  output: Schema.Struct({ ok: Schema.Literal(true), comparison: ComparisonOutput }),
  effects: WRITE,
});

export const tallyComparisons = contract({
  id: "comparisons.tally",
  summary: "Count how often the results of each two arms, and of each two versions of a factory, were preferred over the other's, and how likely chance alone is to give that count.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/comparisons" },
  input: Schema.Struct({ factoryId: QueryText("Only comparisons of this factory.") }),
  output: Schema.Struct({ contests: Schema.Array(ContestSchema) }),
});

export const contracts = [openComparison, getComparison, answerComparison, tallyComparisons] as const;
