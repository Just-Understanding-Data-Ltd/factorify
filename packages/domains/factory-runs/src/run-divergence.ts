/**
 * A run whose workflow was changed so that it no longer fits what the run has done: it started something new
 * although it left out something finished, whose work may now be done and paid for a second time. The worker sees
 * it in a replay; what is kept of it is one event for each attempt, which the run's page and its diagnosis read.
 */
import { and, asc, eq, lt } from "drizzle-orm";
import { Option, Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { appendFactoryEvent, eventTypeInRun } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { findEntry } from "./run-entries";
import { factoryEvents, workflowJournal } from "./schema";

const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ insteadOf: Schema.String })));

/**
 * Record that a new entry came instead of a finished one, inside the caller's transaction. Returns the event the
 * first time in an attempt. What a resumed run tries again may end differently this time, so nothing is said of
 * something finished that came after the start of that: the workflow may have no need of it any more.
 */
export const recordDivergence = (
  db: ControlPlaneSqlite,
  run: { readonly runId: string; readonly attempt: number; readonly factory_id: string; readonly queue_id: string },
  started: { readonly name: string; readonly insteadOf: string | undefined; readonly workerId: string; readonly at: string },
): FactoryEventEnvelope | undefined => {
  const { runId, attempt } = run;
  const { name, insteadOf, workerId, at } = started;
  if (insteadOf === undefined) return undefined;
  const finishedSeq = findEntry(db, runId, insteadOf)?.finished_seq ?? null;
  if (finishedSeq === null) return undefined;
  const mayGoAnotherWay = db
    .select({ id: workflowJournal.id })
    .from(workflowJournal)
    .where(and(eq(workflowJournal.run_id, runId), eq(workflowJournal.status, "invalidated"), lt(workflowJournal.started_seq, finishedSeq)))
    .get();
  if (mayGoAnotherWay) return undefined;
  const event = makeFactoryEventEnvelope({
    eventType: "replay_diverged",
    actor: `worker:${workerId}`,
    runId,
    factoryId: run.factory_id,
    queueId: run.queue_id,
    stageId: name,
    workerId,
    occurredAt: at,
    payload: { attempt, insteadOf },
  });
  // An id of its own for each attempt, so that the log takes only the first.
  const { event: first, inserted } = appendFactoryEvent(db, { ...event, eventId: `evt_diverged_${runId}_${attempt}` });
  return inserted ? first : undefined;
};

/** Where a run first went another way than before, if it did. */
export const firstDivergence = (
  db: ControlPlaneSqlite,
  runId: string,
): { readonly name: string; readonly insteadOf: string; readonly at: string } | undefined => {
  const row = db
    .select()
    .from(factoryEvents)
    .where(and(eq(factoryEvents.run_id, runId), eq(eventTypeInRun, "replay_diverged")))
    .orderBy(asc(factoryEvents.occurred_at), asc(factoryEvents.event_id))
    .get();
  const payload = Option.getOrUndefined(decodePayload(row?.payload_json));
  return row && payload ? { name: row.stage_id ?? "", insteadOf: payload.insteadOf, at: row.occurred_at } : undefined;
};
