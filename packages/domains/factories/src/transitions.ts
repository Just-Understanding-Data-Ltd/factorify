export type JsonVal = string | number | boolean | null | ReadonlyArray<JsonVal> | { readonly [k: string]: JsonVal };
import { Schema } from "effect";

/**
 * Typed conditional stage transition primitives for Factorify Effect workflows.
 * Keeps routing deterministic and type-checked inside workflow definitions while
 * giving the DAG visualizer explicit branch/loop metadata.
 */
export const TransitionPredicateSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("always"),
  }),
  Schema.Struct({
    kind: Schema.Literal("rubric_gte"),
    threshold: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("rubric_lt"),
    threshold: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("status_eq"),
    status: Schema.Literals(["completed", "failed", "skipped", "awaiting_approval"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("field_eq"),
    path: Schema.String,
    value: Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
  }),
  Schema.Struct({
    kind: Schema.Literal("field_in"),
    path: Schema.String,
    values: Schema.Array(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  }),
]);

export type TransitionPredicate = typeof TransitionPredicateSchema.Type;

export const StageTransitionEdgeSchema = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  kind: Schema.Literals(["linear", "branch", "loop", "skip"]),
  conditionLabel: Schema.optionalKey(Schema.String),
  when: TransitionPredicateSchema,
  /** Bounded loop guard: prevents runaway loops when routing backward in a DAG. */
  maxLoops: Schema.optionalKey(Schema.Number),
});

export type StageTransitionEdge = typeof StageTransitionEdgeSchema.Type;

export interface StageTransitionContext {
  readonly status: "completed" | "failed" | "skipped" | "awaiting_approval";
  readonly rubricScore?: number;
  readonly output?: Readonly<Record<string, JsonVal>>;
  readonly loopCounts?: Readonly<Record<string, number>>;
}

const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

type JsonContainer = ReadonlyArray<JsonVal> | { readonly [k: string]: JsonVal };

// Array.isArray alone does not narrow a ReadonlyArray out of a union.
const isJsonArray = (value: JsonContainer): value is ReadonlyArray<JsonVal> => Array.isArray(value);

const readOwnJson = (container: JsonContainer, key: string): JsonVal | undefined => {
  if (isJsonArray(container)) {
    if (key === "length") return container.length;
    return ARRAY_INDEX.test(key) ? container[Number(key)] : undefined;
  }
  return Object.hasOwn(container, key) ? container[key] : undefined;
};

/**
 * Reads a dot path through own JSON properties only, so inherited members such
 * as `constructor` or `__proto__` never resolve.
 */
export const readJsonPath = (root: JsonVal | undefined, dotPath: string): JsonVal | undefined => {
  let cur = root;
  for (const part of dotPath.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = readOwnJson(cur, part);
  }
  return cur;
};

export const evaluateTransitionPredicate = (
  predicate: TransitionPredicate,
  ctx: StageTransitionContext,
): boolean => {
  switch (predicate.kind) {
    case "always":
      return true;
    case "rubric_gte":
      return ctx.rubricScore !== undefined && ctx.rubricScore >= predicate.threshold;
    case "rubric_lt":
      return ctx.rubricScore !== undefined && ctx.rubricScore < predicate.threshold;
    case "status_eq":
      return ctx.status === predicate.status;
    case "field_eq":
      return readJsonPath(ctx.output, predicate.path) === predicate.value;
    case "field_in": {
      const val = readJsonPath(ctx.output, predicate.path);
      return predicate.values.some((v) => v === val);
    }
  }
};

export interface TransitionResolution {
  readonly nextStage: string | null;
  readonly matchedEdge: StageTransitionEdge | null;
  readonly reason: string;
}

/**
 * Resolve the next stage deterministically from typed StageTransitionEdge rules.
 * Evaluates edges in declaration order and respects maxLoops on backward loop edges.
 */
export const resolveNextStageTransition = (
  currentStage: string,
  edges: ReadonlyArray<StageTransitionEdge>,
  ctx: StageTransitionContext,
): TransitionResolution => {
  const candidates = edges.filter((e) => e.from === currentStage);
  for (const edge of candidates) {
    if (!evaluateTransitionPredicate(edge.when, ctx)) continue;
    if (edge.kind === "loop") {
      const limit = edge.maxLoops ?? 2;
      const used = ctx.loopCounts?.[`${edge.from}->${edge.to}`] ?? 0;
      if (used >= limit) continue;
    }
    return {
      nextStage: edge.to === "__end__" ? null : edge.to,
      matchedEdge: edge,
      reason: edge.conditionLabel ?? `${edge.kind}:${edge.when.kind}`,
    };
  }
  return {
    nextStage: null,
    matchedEdge: null,
    reason: "No matching transition edge; workflow terminal.",
  };
};
