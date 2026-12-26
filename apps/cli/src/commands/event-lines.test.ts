import { expect, it } from "vitest";
import type { PlaneEvent } from "./event-feed";
import { ofRun, ofTheRest } from "./event-lines";

/** An event of run_1, at noon in this machine's time zone. */
const NOON = new Date(2026, 5, 1, 12, 0, 0);
const event = (eventType: string, about: Partial<PlaneEvent> = {}): PlaneEvent => ({
  eventId: "evt_1",
  eventType,
  occurredAt: NOON.toISOString(),
  actor: "worker:w1",
  runId: "run_1",
  factoryId: "example-editorial",
  queueId: "default",
  stageId: "write",
  workerId: "w1",
  payload: {},
  ...about,
});
const at = (minutes: number): string => new Date(NOON.getTime() + minutes * 60_000).toISOString();

it.each<[string, Partial<PlaneEvent>, string | undefined]>([
  ["run_created", { payload: { title: "Rivers" } }, 'queued in "default"'],
  ["run_created", { queueId: null, payload: { parentRunId: "run_0" } }, "started by run_0"],
  ["run_claimed", { payload: { attempt: 2 } }, "w1 takes it"],
  ["run_stage_started", {}, '"write" starts'],
  ["run_stage_completed", { payload: { ok: true, durationMs: 95_000, costMillicents: 12_000, rubricScore: null } }, '"write" is done after 2 minutes, for $0.12'],
  ["run_stage_completed", { payload: { ok: true, durationMs: 4_000, costMillicents: 3, rubricScore: 0 } }, '"write" is done after 4 seconds: it scored 0'],
  ["run_stage_completed", { payload: { ok: false, durationMs: 4_000, errorSignature: "timeout" } }, '"write" failed after 4 seconds: timeout'],
  ["run_stage_stopped", { payload: { attempt: 1, durationMs: 4_000, costMillicents: 0 } }, '"write" was stopped after 4 seconds'],
  ["run_stage_stopped", { payload: { attempt: 1, durationMs: 95_000, costMillicents: 12_000 } }, '"write" was stopped after 2 minutes, for $0.12'],
  ["approval_requested", { stageId: "approve" }, 'waits for a person to decide "approve"'],
  ["approval_resolved", { actor: "alice", payload: { decision: "approved" } }, "alice approved it"],
  ["approval_resolved", { actor: "alice", payload: { decision: "rewind" } }, "alice sent it back"],
  ["approval_resolved", { actor: "alice", payload: { decision: "rejected" } }, undefined],
  ["run_rejected", { actor: "alice" }, "alice rejected it"],
  ["run_reset", { actor: "alice", payload: { toStage: "write" } }, 'alice has it go on from "write"'],
  ["replay_diverged", { stageId: "charge-card", payload: { attempt: 2, insteadOf: "charge" } }, 'started "charge-card" and left out "charge", which it had finished: its workflow was changed'],
  ["child_workflow_started", { payload: { childRunId: "run_2" } }, "starts the run run_2"],
  ["child_workflow_completed", { payload: { childRunId: "run_2", childStatus: "passed" } }, "its child run run_2 passed"],
  ["child_workflow_failed", { payload: { childRunId: "run_2", childStatus: "timed_out" } }, "its child run run_2 ran out of time"],
  ["child_workflow_failed", { payload: { childRunId: "run_2", childStatus: "cancelled" } }, "its child run run_2 was cancelled"],
  ["workflow_signal_sent", { actor: "alice", payload: { signalName: "go", matchedWaiter: false, nextRunStatus: "queued" } }, 'alice sent it the signal "go"'],
  ["workflow_signal_sent", { actor: "alice", payload: { signalName: "go", matchedWaiter: true, nextRunStatus: "queued" } }, undefined],
  ["signals_unused", { payload: { signals: '["stop","note"]' } }, "never used the signals stop, note"],
  ["workflow_signal_refused", { actor: "alice", payload: { signalName: "go", reason: "Expected string" } }, 'sets aside the signal "go" that alice sent early, which does not fit: Expected string'],
  ["run_cancel_requested", { actor: "alice", payload: { reason: "Too\nlate" } }, "alice asked to cancel it: Too late"],
  ["run_passed", {}, "passed"],
  ["run_failed", { payload: { errorMessage: "Log in again.", errorSignature: "provider_auth" } }, "failed: Log in again (provider_auth)"],
  ["run_dead_lettered", {}, "failed: w1 went away, and that was its last attempt"],
  ["run_cancelled", { payload: { reason: "cancel_requested", requestedBy: "alice", requestReason: null } }, "alice cancelled it"],
  ["run_terminated", { actor: "alice", payload: { reason: "Too late" } }, "alice terminated it: Too late"],
  ["run_timed_out", {}, "ran out of time"],
])("tells %s as what follows the run's name", (type, about, line) => {
  expect(ofRun(event(type, about))).toBe(line);
  expect(ofTheRest(event(type, about))).toBeUndefined();
});

it.each<[string, PlaneEvent["payload"], string | undefined]>([
  ["sleep", {}, 'waits for "write"'],
  ["wake", { reason: "timer_due" }, "goes on: its time has come"],
  ["wake", { reason: "signal_received" }, "goes on: worker:w1 sent the signal"],
  ["wake", { reason: "child_ended" }, "goes on: its child run is over"],
  ["wake", {}, "goes on"],
  ["release", { reason: "step_needs_another_worker" }, 'is handed on: "write" needs another worker'],
  ["release", { reason: "wait_answered" }, undefined],
  ["release", { reason: "provider_at_reserve" }, `waits at "write": only the reserve of its agent is left`],
  ["release", { reason: "spend_cap_reached" }, `is put off: today's spend cap leaves too little for "write"`],
  ["release", {}, "is queued again: w1 let go of it"],
  ["reclaim", {}, "is queued again: w1 went away"],
  ["complete", { notBefore: at(5), errorSignature: "rate_limit" }, "tries again at 12:05:00: rate_limit"],
  ["complete", { notBefore: at(24 * 60), errorSignature: "rate_limit" }, "tries again at 12:00:00 on 2026-06-02: rate_limit"],
  ["hold", {}, undefined],
  ["approval", {}, undefined],
])("tells how a run was moved on: %s %j", (kind, payload, line) => {
  expect(ofRun(event("run_transitioned", { payload: { kind, ...payload } }))).toBe(line);
});

it.each<[string, PlaneEvent["payload"], string | undefined]>([
  ["queue_paused", {}, 'The queue "default" is paused.'],
  ["queue_resumed", {}, 'The queue "default" goes on.'],
  ["queue_draining", {}, 'The queue "default" takes nothing new.'],
  ["queue_limit_changed", { from: 4, to: 2, signal: "rate_limit" }, 'The queue "default" runs at most 2 at a time now, not 4, because of a rate limit.'],
  ["queue_limit_changed", { from: 2, to: 3, signal: null }, 'The queue "default" runs up to 3 at a time again.'],
  ["andon_triggered", { signature: "timeout", failures: 5 }, 'The queue "default" runs one at a time until one passes or waits for a person: 5 runs in a row failed with timeout.'],
  ["worker_registered", { hostSlug: "studio" }, "The worker w1 (studio) is online."],
  ["worker_drained", {}, "The worker w1 takes nothing new."],
  ["worker_resumed", {}, "The worker w1 takes runs again."],
  ["worker_deregistered", { releasedRuns: 0 }, "The worker w1 stopped."],
  ["worker_deregistered", { releasedRuns: 2 }, "The worker w1 stopped and let go of 2 runs."],
  ["worker_reclaimed", { offlineCount: 1, reclaimedRuns: 2 }, "1 worker went away."],
  ["worker_reclaimed", { offlineCount: 0, reclaimedRuns: 2 }, undefined],
  ["backup_completed", {}, "A copy of the database was saved."],
  ["schedule_created", {}, undefined],
])("tells %s %j as a sentence", (type, payload, line) => {
  expect(ofTheRest(event(type, { payload }))).toBe(line);
  expect(ofRun(event(type, { payload }))).toBeUndefined();
});
