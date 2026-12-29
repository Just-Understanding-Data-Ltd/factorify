/** What is told of a workspace. Effect only, so that a client can read it. */
import { Schema } from "effect";

/** A workspace as a list of them tells it: how many runs it has, and how many of them are under way or wait for a person. */
export const WorkspaceSummarySchema = Schema.Struct({
  workspaceId: Schema.String,
  runs: Schema.Finite.annotate({ description: "Every run of it." }),
  open: Schema.Finite.annotate({ description: "Those that have not ended." }),
  waitingForPerson: Schema.Finite.annotate({ description: "Those that wait for a person, as the bucket human-approval of runs.list counts them." }),
  unjudged: Schema.Finite.annotate({ description: "Those that passed and that nobody has judged, as the bucket unjudged counts them." }),
  lastRunAt: Schema.String.annotate({ description: "When its newest run was created." }),
}).annotate({ identifier: "WorkspaceSummary" });
export type WorkspaceSummary = typeof WorkspaceSummarySchema.Type;
