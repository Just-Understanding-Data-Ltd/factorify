/**
 * TEMPORARY, delete when wf/sdk is merged. Stand-ins for what `@tx-agent-kit/sdk` and
 * `@tx-agent-kit/sdk/engine` export there, with the same names and shapes:
 *   from "@tx-agent-kit/sdk":        AnyWorkflow, isWorkflow
 *   from "@tx-agent-kit/sdk/engine": AttemptEnd, runWorkflow, workflowRegistry, WorkflowRegistry, DuplicateWorkflow
 * `RunJournal` there also has `runId` and `attempt`, which run-journal.ts already gives.
 */
import { JournalError, type RunJournal as PublishedJournal, type StepHost } from "@tx-agent-kit/sdk";
import { workflowKey, type WorkflowRef } from "@tx-agent-kit/sdk/protocol";
import { Effect, Schema } from "effect";

export type AnyWorkflow = WorkflowRef;

export interface RunJournal extends PublishedJournal {
  readonly runId: string;
  readonly attempt: number;
}

export type AttemptEnd =
  | { readonly end: "finished"; readonly status: string }
  | { readonly end: "released"; readonly reason: "waiting" | "elsewhere" | "retry"; readonly status: string }
  | { readonly end: "cancelled" };

export class DuplicateWorkflow extends Schema.TaggedError<DuplicateWorkflow>()("DuplicateWorkflow", { message: Schema.String }) {}

export interface WorkflowRegistry {
  readonly keys: ReadonlyArray<string>;
  readonly find: (ref: WorkflowRef) => AnyWorkflow | undefined;
}

export const isWorkflow = <A>(value: A): value is A & AnyWorkflow =>
  typeof value === "object" && value !== null && "name" in value && "version" in value && typeof value.name === "string" && typeof value.version === "number";

export const workflowRegistry = (workflows: Iterable<AnyWorkflow>): Effect.Effect<WorkflowRegistry, DuplicateWorkflow> =>
  Effect.gen(function* () {
    const byKey = new Map<string, AnyWorkflow>();
    for (const workflow of workflows) {
      const key = workflowKey(workflow);
      if ((byKey.get(key) ?? workflow) !== workflow) return yield* new DuplicateWorkflow({ message: `Two workflows are ${key}` });
      byKey.set(key, workflow);
    }
    return { keys: [...byKey.keys()], find: (ref) => byKey.get(workflowKey(ref)) };
  });

export const runWorkflow = (
  workflow: AnyWorkflow,
  _machine: { readonly journal: RunJournal; readonly host: StepHost },
): Effect.Effect<AttemptEnd, JournalError> =>
  Effect.fail(new JournalError({ reason: "refused", message: `The engine that runs ${workflowKey(workflow)} is not merged yet` }));
