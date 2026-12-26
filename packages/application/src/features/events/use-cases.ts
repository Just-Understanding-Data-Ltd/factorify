/**
 * The instrumentation event log: its JSON Schema, a filtered keyset page of past events, and ingest
 * of events from workers and the CLI. The live stream is served by the transport.
 */
import { Effect } from "effect";
import { buildInstrumentationJsonSchema, type FactoryEventType } from "@domains/factory-runs";
import { refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

/** What the control plane did to a run, a queue's limit, a proposal, a factory or who approves its work, what was measured of a run, and when it last pruned, backed up or cleaned up a machine: it reads some of these back to decide by. */
const CONTROL_PLANE_EVENTS: ReadonlySet<FactoryEventType> = new Set([
  "run_claimed",
  "run_passed",
  "run_failed",
  "run_rejected",
  "run_dead_lettered",
  "run_transitioned",
  "run_reset",
  "run_cancel_requested",
  "signals_unused",
  "run_cancelled",
  "run_terminated",
  "run_timed_out",
  "run_attempt_closed",
  "replay_diverged",
  "run_stage_stopped",
  "workflow_signal_refused",
  "external_ref_recorded",
  "metric_recorded",
  "run_history_pruned",
  "queue_limit_changed",
  "approval_rule_updated",
  "factory_stopped",
  "factory_started",
  "supervisor_updated",
  "supervisor_asked",
  "supervisor_change_loaded",
  "local_files_moved",
  "backup_completed",
  "gepa_candidate_created",
  "gepa_candidate_refused",
  "gepa_proposal_skipped",
  "disk_cleanup_ended",
  "worktree_cleanup_ended",
]);

export const eventSchema = useCase({
  ...contract.eventSchema,
  deps: [],
  run: () => Effect.succeed({ schema: buildInstrumentationJsonSchema() }),
});

export const eventLog = useCase({
  ...contract.eventLog,
  deps: ["instrumentation"],
  run: (deps, input) =>
    deps.instrumentation.listEventsKeyset({
      ...(input.eventType ? { eventTypes: input.eventType.split(",").map((type) => type.trim()) } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.factoryId ? { factoryId: input.factoryId } : {}),
      ...(input.workerId ? { workerId: input.workerId } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.limit,
    }),
});

export const ingestEvent = useCase({
  ...contract.ingestEvent,
  deps: ["instrumentation"],
  run: (deps, evt) =>
    Effect.gen(function* () {
      if (evt.source === "control-plane" || CONTROL_PLANE_EVENTS.has(evt.eventType)) {
        return yield* refuse("unauthorized", "External callers cannot ingest control-plane events");
      }
      const saved = yield* deps.instrumentation.ingest(evt);
      return { ok: true as const, eventId: saved.eventId };
    }),
});

export const eventUseCases = [eventSchema, eventLog, ingestEvent] as const;
