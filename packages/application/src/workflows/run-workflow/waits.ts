/** Wait handling (`askWait`, `readWait`, child resume/spawn) for typed workflows. */
import { Effect } from "effect";
import {
  awaitChildAgain,
  childLeftOff,
  entryOutcome,
  type FactoryEventEnvelope,
  factoryCalled,
  findEntry,
  findWorkflowRun,
  finishDueTimers,
  finishEntry,
  isTerminalRunStatus,
  pendingCancelRequest,
  pinnedWorkflow,
  pinRunManifest,
  planRunReset,
  recordDivergence,
  registerSignalWaiter,
  releaseRuns,
  type RunEntryRow,
  runStatus,
  spawnChildRun,
  type SpawnedChildRun,
  startEntry,
  takeBufferedSignal,
} from "@domains/factory-runs";
import { someWorkerHas } from "@domains/hosts";
import {
  type AskWaitInput,
  type AskWaitReply,
  type EntryOutcome,
  HUMAN_APPROVAL_SIGNAL,
  MAX_TIMER_MS,
  type Wait,
  WORKSPACE_BUDGET_EXCEEDED,
  workflowKey,
} from "@factorify/sdk/protocol";
import { newHexId } from "@factorify/runtime";
import { ControlPlaneError } from "../../platform/schemas";
import { refuse } from "../../platform/use-case";
import { announceChildSpawn, childSpawnContext } from "../child-spawn";
import { resetRun } from "../reset-run";
import { approveByRule, judgeReview } from "../review-rule";
import type { LeasedRun, RunWorkflowContext } from "./shared";

export const makeWaitHandlers = (ctx: RunWorkflowContext) => {
  const { orm, deps, leased, journalFull } = ctx;

  /**
   * The child that a resumed run goes on with (INV-DUR-059). One that has ended is resumed, so what it did and paid for
   * stands, and one that passed since gives its value again.
   */
  const goOnWithChild = (
    runId: string,
    wait: Extract<Wait, { readonly kind: "child" }>,
    at: string,
  ): { readonly childRunId?: string; readonly events: ReadonlyArray<FactoryEventEnvelope> } => {
    const childRunId = childLeftOff(orm, runId, wait);
    const child = childRunId === undefined ? undefined : findWorkflowRun(orm, childRunId);
    if (childRunId === undefined || !child) return { events: [] };
    const actor = `run:${runId}`;
    const events = pendingCancelRequest(orm, childRunId)
      ? releaseRuns(orm, { held: { runId: childRunId }, kind: "release", actor, retry: deps.getConfig().retry, now: new Date(at) }).events
      : [];
    if (!isTerminalRunStatus(runStatus(orm, childRunId))) return { childRunId, events };
    const versionOf = (manifestJson: string) => {
      const workflow = pinnedWorkflow(manifestJson);
      return workflow ? workflowKey(workflow) : "";
    };
    const version = versionOf(child.manifest_json);
    if (version !== versionOf(pinRunManifest(orm, wait.factoryId, "{}")) && !someWorkerHas(orm, version)) return { events };
    const planned = planRunReset(orm, { runId: childRunId, invalidateDownstream: true });
    const reset = planned.ok ? resetRun(orm, planned.plan, { mode: "resume", actor, at }) : undefined;
    return reset === undefined || "code" in reset ? { events } : { childRunId, events: [...events, ...reset] };
  };

  /** Start a wait: set the timer, start the child run, or let the factory's rule approve the review. */
  const startWait = (
    run: LeasedRun,
    workerId: string,
    asked: Wait,
    at: string,
  ): { readonly child?: SpawnedChildRun; readonly events?: ReadonlyArray<FactoryEventEnvelope> } | ControlPlaneError => {
    const { runId, attempt } = run;
    const full = journalFull(runId);
    if (full) return full;
    const wait = asked.kind === "child" ? { ...asked, factoryId: factoryCalled(orm, asked.factoryId) } : asked;
    const entry = { runId, name: wait.name, kind: wait.kind, attempt, workerId, at, wait };
    switch (wait.kind) {
      case "review": {
        const row = startEntry(orm, entry);
        const { passed, reason: note } = judgeReview(orm, run);
        return passed ? { events: approveByRule(orm, row, { run, note, at }) } : {};
      }
      case "timer": {
        if (!(wait.durationMs >= 0 && wait.durationMs <= MAX_TIMER_MS)) {
          return refuse("bad_request", `Timer "${wait.name}" lasts ${wait.durationMs} ms; use 0 to ${MAX_TIMER_MS}`);
        }
        startEntry(orm, { ...entry, wakeAt: new Date(Date.parse(at) + wait.durationMs).toISOString() });
        return {};
      }
      case "signal": {
        if (wait.name === HUMAN_APPROVAL_SIGNAL) return refuse("bad_request", `"${wait.name}" is how a review is decided. Give the signal another name`);
        const row = startEntry(orm, entry);
        const { taken, events } = takeBufferedSignal(orm, row, at);
        if (!taken) registerSignalWaiter(orm, row, at);
        return { events };
      }
      case "child": {
        const { childRunId: left, events } = goOnWithChild(runId, wait, at);
        if (left !== undefined) {
          startEntry(orm, { ...entry, childRunId: left });
          awaitChildAgain(orm, { runId, stageId: wait.name, factoryId: wait.factoryId, childRunId: left, inputJson: JSON.stringify(wait.input), at });
          return { events };
        }
        const childRunId = newHexId("run");
        const spawned = spawnChildRun(
          orm,
          {
            parentRunId: runId,
            parentStageId: wait.name,
            factoryId: wait.factoryId,
            runId: childRunId,
            armId: wait.armId,
            workspaceId: wait.workspaceId,
            title: wait.title,
            payloadJson: JSON.stringify(wait.input),
            parentClosePolicy: wait.parentClosePolicy,
            at,
          },
          childSpawnContext(orm, deps.getConfig(), at),
        );
        if (spawned instanceof ControlPlaneError) {
          const signature = spawned.code === "budget_exceeded" ? WORKSPACE_BUDGET_EXCEEDED : "child_refused";
          finishEntry(orm, startEntry(orm, entry), { outcome: { ok: false, error: { signature, message: spawned.message } }, at });
          return { events };
        }
        startEntry(orm, { ...entry, childRunId });
        return { child: spawned.child, events };
      }
    }
  };

  /** A wait's outcome, once it has one. A timer may be due since it was last looked at. */
  const readWait = (row: RunEntryRow, at: string): EntryOutcome | undefined => {
    const outcome = entryOutcome(row);
    if (outcome) return outcome;
    if (row.kind !== "timer") return undefined;
    finishDueTimers(orm, row.run_id, at);
    const now = findEntry(orm, row.run_id, row.activity_name);
    return now && entryOutcome(now);
  };

  const askWait = (workerId: string, input: AskWaitInput): Effect.Effect<AskWaitReply, ControlPlaneError> =>
    Effect.gen(function* () {
      const { runId, wait, insteadOf } = input;
      const { reply, child, events = [] } = yield* leased(
        workerId,
        input,
        (run, at): { readonly reply: AskWaitReply; readonly child?: SpawnedChildRun; readonly events?: ReadonlyArray<FactoryEventEnvelope> } | ControlPlaneError => {
          if (pendingCancelRequest(orm, runId) !== undefined) return { reply: { state: "cancelled" } };
          const asked = findEntry(orm, runId, wait.name);
          if (asked && asked.kind !== wait.kind) return refuse("bad_request", `"${wait.name}" is already a ${asked.kind} in run "${runId}"`);
          const started = asked ? {} : startWait(run, workerId, wait, at);
          if (started instanceof ControlPlaneError) return started;
          const row = asked ?? findEntry(orm, runId, wait.name);
          const outcome = row && readWait(row, at);
          const diverged = asked ? undefined : recordDivergence(orm, run, { name: wait.name, insteadOf, workerId, at });
          return { ...started, events: [...(started.events ?? []), ...(diverged ? [diverged] : [])], reply: outcome ? { state: "ready", outcome } : { state: "waiting" } };
        },
      );
      for (const event of events) deps.instrumentation.announce(event);
      if (child && wait.kind === "child") yield* announceChildSpawn(deps, child, wait.factoryId);
      return reply;
    });

  return { askWait, readWait };
};
