/** A run's place among the runs that started each other: its ancestors, and the tree below it. Effect only. */
import { Schema } from "effect";

export const RunBreadcrumbNode = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  parent_stage_id: Schema.NullOr(Schema.String),
  depth: Schema.Finite,
});
export type RunBreadcrumbNode = typeof RunBreadcrumbNode.Type;

export const DescendantRun = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  current_stage: Schema.String,
  parent_run_id: Schema.NullOr(Schema.String),
  parent_stage_id: Schema.NullOr(Schema.String),
  root_run_id: Schema.NullOr(Schema.String),
  depth: Schema.Finite,
  attempts: Schema.Finite,
  cost_millicents: Schema.Finite,
  rubric_score: Schema.NullOr(Schema.Finite),
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type DescendantRun = typeof DescendantRun.Type;

export interface ChildWorkflowNode extends DescendantRun {
  readonly children: ReadonlyArray<ChildWorkflowNode>;
}

/** A run below another, with the runs below it. It holds itself, so its JSON Schema cannot do without the name. */
export const ChildWorkflowNodeSchema = Schema.Struct({
  ...DescendantRun.fields,
  children: Schema.Array(Schema.suspend((): Schema.Codec<ChildWorkflowNode> => ChildWorkflowNodeSchema)),
}).annotate({ identifier: "ChildWorkflowNode" });
