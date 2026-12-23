/** Why a run is where it is, in plain words, and what to do about it. It only reads. */
import { Effect, Option, Schema } from "effect";
import {
  attemptsUsed,
  attemptStartedAt,
  CLOSING_EVENTS,
  endedAttempts,
  entryBefore,
  EXTERNAL_REF_CONFLICT,
  type FactoryRunRow,
  finishedEntries,
  firstDivergence,
  journalSize,
  lastFailure,
  liveEntries,
  pendingCancelRequest,
  pinnedWorkflow,
  runStatus,
  stepsUnderWay,
  unreadSignal,
  usualStepMs,
} from "@domains/factory-runs";
import type { Worker } from "@domains/hosts";
import { attempt } from "@factorify/runtime";
import { MAX_JOURNAL_BYTES, MAX_LIVE_ENTRIES, WORKER_LOST, workflowKey } from "@factorify/sdk/protocol";
import type { Finding, RunDiagnosis } from "../../platform/schemas-diagnosis";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { ago, duration, endedBy, errorText, listed, scoredText, sentence } from "../../platform/words";
import { lastHeardFrom, nameOf, START_WORKER, workflowsOf } from "./parts";
import { queuedRun } from "./queued-run";
import { waysBack } from "./waiting-reviews";

type Deps = Pick<ControlPlaneDeps, "db" | "configStore" | "dispatch" | "workerRegistry" | "instrumentation">;
type Run = FactoryRunRow & { readonly pass_threshold: number };

const sendCommand = (runId: string, signal: string): string => `pnpm factorify cp signals.send --runId ${runId} --signalName ${signal}`;

/** A worker that has missed this many heartbeats is not just late. */
const MISSED_HEARTBEATS = 3;

/** From how many entries on a run's journal is long: most of the way is left to see why. */
const LONG_JOURNAL = 1000;
const MIB = 1024 * 1024;
const LARGE_JOURNAL = 10 * MIB;

const resumeCommand = (runId: string, fromStep?: string): string =>
  `pnpm factorify cp runs.resume --runId ${runId}${fromStep === undefined ? "" : ` --fromStage ${fromStep}`}`;

const scored = ({ rubric_score, pass_threshold, blocker_count }: Run): string =>
  rubric_score === null ? "" : ` ${scoredText(rubric_score, pass_threshold, blocker_count)}`;

const runningRun = (deps: Deps, run: Run, registered: ReadonlyArray<Worker>, now: number) =>
  attempt("read what a run is doing", (): ReadonlyArray<Finding> => {
    const { orm } = deps.db;
    const { workers, retry } = deps.configStore.getConfig();
    const workerId = run.leased_by_worker ?? "unknown";
    const worker = registered.find(({ worker_id }) => worker_id === workerId);
    const name = worker ? nameOf(worker) : workerId;
    const cancel = pendingCancelRequest(orm, run.id);
    const startedAt = attemptStartedAt(orm, run.id, run.attempts) ?? run.updated_at;
    const heardAt = worker && worker.status !== "offline" ? Date.parse(worker.last_heartbeat_at) : 0;
    const leaseEnds = run.lease_expires_at === null ? now : Date.parse(run.lease_expires_at);

    if (leaseEnds <= now || heardAt < now - MISSED_HEARTBEATS * workers.heartbeatIntervalSec * 1000) {
      const until = Math.max(now, worker ? Math.min(leaseEnds, heardAt + workers.leaseReclaimTtlSec * 1000) : leaseEnds);
      const when = `in ${duration(until - now)}`;
      const then = cancel
        ? `ends cancelled ${when}.`
        : attemptsUsed(orm, run.id, { at: new Date(now).toISOString() }).used >= retry.maxAttempts
          ? `fails ${when}: this was its last attempt.`
          : `goes back on its queue ${when}.`;
      const gone = worker ? `${lastHeardFrom(worker, now)}. If that worker stays away, the run` : "is not registered any more. The run";
      const step = run.current_stage === "" ? "" : `, at "${run.current_stage}",`;
      return [
        {
          code: "worker_gone",
          text: `${name} holds it${step} and ${gone} ${then}`,
          todo: `Look at that worker, and start it again if it stopped: ${START_WORKER}`,
          since: startedAt,
          until: new Date(until).toISOString(),
        },
      ];
    }

    const underWay = stepsUnderWay(orm, { runId: run.id, attempt: run.attempts });
    const usual = usualStepMs(orm, { runId: run.id, factoryId: run.factory_id, armId: run.arm_id }, underWay.map((entry) => entry.activity_name));
    const steps = underWay.map(({ activity_name: step, started_at, created_at }): Finding => {
      const since = started_at ?? created_at;
      const usualMs = usual.get(step);
      const usually = usualMs === undefined ? "" : ` It usually takes ${duration(usualMs)}.`;
      return { code: "step_runs", text: `"${step}" has run for ${duration(now - Date.parse(since))} on ${name}.${usually}`, since };
    });
    const held = `${name} has held it for ${duration(now - Date.parse(startedAt))}, and no step of it runs now.`;
    const full = worker?.load?.queues.find(({ waiting, running, limit }) => waiting > 0 && running >= limit);
    const idle: Finding = full
      ? { code: "waits_for_room", text: `${held} A step waits for room there: ${full.name} runs ${full.running} of at most ${full.limit}.`, since: startedAt }
      : { code: "between_steps", text: held, since: startedAt };
    const why = cancel?.note ? `: ${sentence(cancel.note)}` : ".";
    return [
      ...(cancel
        ? [{ code: "cancel_waits", text: `${cancel.sender} asked to cancel it ${ago(cancel.created_at, now)}${why} It ends once its step has stopped.`, since: cancel.created_at }]
        : []),
      ...(steps.length > 0 ? steps : [idle]),
    ];
  });

/** How to decide a review. It names the review only when several wait. */
const howToDecide = (run: Run, review: string, { places, target }: ReturnType<typeof waysBack>, isOneOfMany: boolean): string => {
  const command = (verb: string) => `pnpm factorify ${verb} ${run.id}${isOneOfMany ? ` --review ${review}` : ""}`;
  if (places.length === 0) return `Decide it: ${command("approve")}, or ${command("reject")}`;
  const others = places.filter((place) => place !== target);
  const elsewhere = others.length === 0 ? "" : `, or with --to to ${listed(others)}`;
  const back = target === undefined ? `Name the step with --to: ${listed(places)}` : `That goes back to "${target}"${elsewhere}`;
  return `Decide it: ${command("approve")}, ${command("reject")}, or ${command("send-back")} --note "what to change". ${back}.`;
};

const waitingRun = Effect.fnUntraced(function* (deps: Deps, run: Run, registered: ReadonlyArray<Worker>, now: number) {
  const entries = yield* attempt("read what a run waits for", () => liveEntries(deps.db.orm, run.id));
  const awaited = entries.filter((entry) => entry.awaited === 1);
  const reviews = awaited.filter(({ kind }) => kind === "review");
  const findings = yield* Effect.forEach(
    awaited,
    Effect.fnUntraced(function* (entry) {
      const { activity_name: name, created_at, started_at, child_run_id, wake_at } = entry;
      const since = started_at ?? created_at;
      const waited = `It has waited ${duration(now - Date.parse(since))} for`;
      switch (entry.kind) {
        case "review": {
          const ways = waysBack(name, entries);
          const todo = howToDecide(run, name, ways, reviews.length > 1);
          return { code: "waits_for_review", text: `${waited} a person to decide "${name}".${scored(run)}`, todo, since } satisfies Finding;
        }
        case "signal": {
          const todo = `Send it, with --payloadJson when the workflow expects a value: ${sendCommand(run.id, name)}`;
          return { code: "waits_for_signal", text: `${waited} the signal "${name}".`, todo, since } satisfies Finding;
        }
        case "child": {
          const child = child_run_id === null ? undefined : yield* deps.dispatch.getRun(child_run_id);
          if (!child) return { code: "waits_for_child", text: `${waited} a child run, "${name}", that is gone.`, todo: `End it: pnpm factorify cancel ${run.id}`, since } satisfies Finding;
          const text = `${waited} its child run ${child.id} ("${child.title}"), which is ${child.status}.`;
          return { code: "waits_for_child", text, todo: `See what keeps that one: pnpm factorify diagnose ${child.id}`, since } satisfies Finding;
        }
        default: {
          const until = wake_at ?? since;
          const text = `It sleeps until its timer "${name}" is due, in ${duration(Date.parse(until) - now)}.`;
          return { code: "waits_for_timer", text, since, until } satisfies Finding;
        }
      }
    }),
  );
  const pinned = pinnedWorkflow(run.manifest_json);
  const workflow = pinned && workflowKey(pinned);
  const isServed = workflow === undefined || registered.some((worker) => worker.status === "online" && workflowsOf(worker).includes(workflow));
  const unserved: ReadonlyArray<Finding> = isServed
    ? []
    : [{ code: "no_workflow", text: `No online worker has ${workflow}, which it needs to go on after that.`, todo: `Start a worker that has ${workflow}.` }];
  return findings.length > 0
    ? [...findings, ...unserved]
    : [{ code: "waits", text: `It is ${run.status}, and its journal does not say for what.`, todo: `Carry on: ${resumeCommand(run.id)}` } satisfies Finding];
});

/** How an attempt ends that came to nothing. */
const WASTED: ReadonlySet<string> = new Set(["requeued", "dead_lettered", "retried", "failed"]);

const failedRun = (deps: Deps, run: Run, at: string, now: number) =>
  attempt("read how a run failed", (): Finding => {
    const { orm } = deps.db;
    const when = ago(at, now);
    const step = run.current_stage;
    const again = `carry on from there: ${resumeCommand(run.id)}`;
    const latest = endedAttempts(orm, run.id).filter(({ outcome }) => outcome !== "released").reverse();
    const last = latest[0];
    /** How many attempts in a row came to nothing, up to this one. */
    const triesUpTo = (attemptNumber: number) => {
      const until = latest.filter((each) => each.attempt <= attemptNumber);
      const useful = until.findIndex(({ outcome }) => !WASTED.has(outcome));
      return useful === -1 ? until.length : useful;
    };
    const workerLost = (lost: { readonly workerId: string | null; readonly attempt: number; readonly step: string; readonly at: string }): Finding => ({
      code: "worker_lost",
      text: `Its worker, ${lost.workerId ?? "unknown"}, went away${lost.step === "" ? "" : ` at "${lost.step}"`} ${ago(lost.at, now)}, and it had no attempt left after ${triesUpTo(lost.attempt)}.`,
      todo: `See in that worker's log what stopped it, then ${again}`,
      since: at,
    });
    if (last?.outcome === "dead_lettered") return workerLost({ ...last, step, at });
    const tries = last ? triesUpTo(last.attempt) : 0;
    const signature = last?.failure?.errorSignature;
    const error = errorText(last?.failure?.errorMessage ?? run.last_error ?? undefined, signature);
    if (pinnedWorkflow(run.manifest_json) === undefined) {
      return { code: "failed", text: `It failed ${when}: ${sentence(error)}`, todo: "It was made of stages, from before workflows. Queue its input again instead.", since: at };
    }
    const entries = liveEntries(orm, run.id);
    const cause = lastFailure(entries, signature);
    if (cause?.kind === "child" && cause.child_run_id !== null) {
      return {
        code: "failed",
        text: `It failed ${when}, with its child run ${cause.child_run_id}: ${sentence(error)}`,
        todo:
          runStatus(orm, cause.child_run_id) === "passed"
            ? `That one has passed since. Go on with what it made: ${resumeCommand(run.id)}`
            : `See what that one ran into, and put it right: pnpm factorify diagnose ${cause.child_run_id}. Then have both go on where they were: ${resumeCommand(run.id)}`,
        since: at,
      };
    }
    if (cause && signature === WORKER_LOST) {
      return workerLost({ workerId: cause.worker_id, attempt: cause.attempt ?? 0, step: cause.activity_name, at: cause.finished_at ?? at });
    }
    const unread = unreadSignal(orm, run.id, entries)?.activity_name;
    if (unread !== undefined) {
      return {
        code: "failed",
        text: `It failed ${when}, because of the signal "${unread}": ${sentence(error)}`,
        todo: `Have it wait for that signal again: ${resumeCommand(run.id)}. Then send one that fits: ${sendCommand(run.id, unread)} --payloadJson <value>`,
        since: at,
      };
    }
    const reached = entries.find((entry) => entry.activity_name === step);
    // Nothing is left to try again when every step did what it should, and a judge turned the result down.
    const target = signature === "below_pass_mark" && reached ? entryBefore(entries, reached) : undefined;
    // Saving failed and not the work, so what the step made is out there. Going on does that step again.
    const repair =
      signature === EXTERNAL_REF_CONFLICT
        ? `What "${step}" made is still there, and doing it again makes all of it once more. So take that away first, and see to it that no two runs make the same. Then ${again}`
        : `Put that right, then ${again}`;
    const place = step === "" ? "" : ` ${reached?.status === "completed" && cause === undefined && target === undefined ? "after" : "at"} "${step}"`;
    return {
      code: "failed",
      text: `It failed${place} ${when}${tries > 1 ? `, after ${tries} attempts` : ""}: ${sentence(error)}`,
      todo: target === undefined ? repair : `Have its work done again from a step: ${resumeCommand(run.id, target)}`,
      since: at,
    };
  });

const decodeReason = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      reason: Schema.optional(Schema.NullOr(Schema.String)),
      requestedBy: Schema.optional(Schema.NullOr(Schema.String)),
      requestReason: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);

const endedRun = Effect.fnUntraced(function* (deps: Deps, run: Run, now: number) {
  const { events } = yield* deps.instrumentation.listEventsKeyset({ runId: run.id, eventTypes: CLOSING_EVENTS[run.status] ?? [], limit: 1 });
  const [closed] = events;
  const at = closed?.occurred_at ?? run.updated_at;
  const when = ago(at, now);
  switch (run.status) {
    case "passed":
      return { code: "passed", text: `It passed ${when}.${scored(run)}`, since: at } satisfies Finding;
    case "failed":
      return yield* failedRun(deps, run, at, now);
    case "timed_out": {
      const limit = run.execution_timeout_sec === null ? "" : `: all of it may take ${duration(run.execution_timeout_sec * 1000)}`;
      return { code: "timed_out", text: `It ran out of time ${when}${limit}.`, todo: `To give it that long again: ${resumeCommand(run.id)}`, since: at } satisfies Finding;
    }
    case "rejected": {
      const by = closed?.actor ?? "somebody";
      const review = finishedEntries(yield* attempt("read who rejected a run", () => liveEntries(deps.db.orm, run.id)))
        .filter(({ row, outcome }) => row.kind === "review" && !outcome.ok)
        .at(-1);
      const place = review ? ` at "${review.row.activity_name}"` : "";
      const note = review && !review.outcome.ok && review.outcome.error.message !== `Rejected by ${by}` ? `: ${sentence(review.outcome.error.message)}` : ".";
      return { code: "rejected", text: `${by} rejected it${place} ${when}${note}`, since: at } satisfies Finding;
    }
    default: {
      const { who, why } = endedBy(closed?.actor ?? "somebody", Option.getOrElse(decodeReason(closed?.payload_json), () => ({})));
      return { code: run.status, text: `${who} ${run.status} it ${when}${why === undefined ? "." : `: ${sentence(why)}`}`, since: at } satisfies Finding;
    }
  }
});

/** What a run's journal shows to be wrong, in whatever state the run is. */
const inItsJournal = (deps: Deps, runId: string) =>
  attempt("read what a run's journal shows", (): ReadonlyArray<Finding> => {
    const { orm } = deps.db;
    const findings: Array<Finding> = [];
    const diverged = firstDivergence(orm, runId);
    if (diverged) {
      const { name, insteadOf, at } = diverged;
      findings.push({
        code: "replay_diverged",
        text: `Its workflow was changed while it was under way: it started "${name}" and did not ask for "${insteadOf}", which the run had finished.`,
        todo: `See whether "${name}" did the work of "${insteadOf}" a second time. Raise the workflow's version for a change like this`,
        since: at,
      });
    }
    const { entries, bytes } = journalSize(orm, runId);
    if (entries >= LONG_JOURNAL) findings.push({ code: "long_journal", text: `Its journal has ${entries} entries. With ${MAX_LIVE_ENTRIES} it can start nothing more, and fails.` });
    if (bytes >= LARGE_JOURNAL) {
      const text = `Its steps have saved ${Math.floor(bytes / MIB)} MiB. With ${MAX_JOURNAL_BYTES / MIB} it can start nothing more, and fails.`;
      findings.push({ code: "large_journal", text, todo: "Put large output in files, and save where they are" });
    }
    return findings;
  });

/** What to do about a run that ended, where resuming it is refused because retention deleted its history (INV-DUR-050). */
const withoutHistory = (run: Run, finding: Finding): Finding =>
  run.history_pruned_at === null || finding.todo === undefined
    ? finding
    : { ...finding, todo: "Its history was deleted, so it cannot go on from where it was. Queue its input again as a new run." };

export const diagnoseRun = Effect.fnUntraced(function* (deps: Deps, run: Run) {
  const now = Date.now();
  const registered = yield* deps.workerRegistry.list();
  const state: ReadonlyArray<Finding> =
    run.status === "queued"
      ? yield* queuedRun(deps, run, registered, now)
      : run.status === "running"
        ? yield* runningRun(deps, run, registered, now)
        : CLOSING_EVENTS[run.status] === undefined
          ? yield* waitingRun(deps, run, registered, now)
          : [withoutHistory(run, yield* endedRun(deps, run, now))];
  const findings = [...state, ...(yield* inItsJournal(deps, run.id))];
  const workflow = pinnedWorkflow(run.manifest_json);
  return {
    run: {
      id: run.id,
      title: run.title,
      factoryId: run.factory_id,
      queueId: run.queue_id,
      status: run.status,
      step: run.current_stage,
      workflow: workflow ? workflowKey(workflow) : null,
      attempts: run.attempts,
    },
    findings: [...findings.filter(({ todo }) => todo !== undefined), ...findings.filter(({ todo }) => todo === undefined)],
  } satisfies RunDiagnosis;
});
