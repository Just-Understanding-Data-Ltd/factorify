/**
 * What a supervisor does to its factory, asked for by the worker that carries its launch out. Each call names the
 * launch, and the factory is always the one that this launch looks after. Nothing is done any more once a person has
 * ended the launch, whether or not its worker knows yet, nor what its settings do not allow (INV-WF-117).
 */
import { changeInWords, changesTried, findSupervisor, isChangeOnRecord, isHeldBy, launchInput, listStops, lookedUntil, noteChange, openStop, tryAgainWith } from "@domains/factories";
import {
  appendFactoryEvent,
  findRunRow,
  holdsRunLease,
  isMade,
  lastSentBackBy,
  listExternalRefs,
  makeFactoryEventEnvelope,
  pendingCancelRequest,
  planRunReset,
  sha256Hex,
} from "@domains/factory-runs";
import { workerProcesses } from "@domains/hosts";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction, refuse } from "@factorify/runtime";
import type { SupervisorSettings } from "@factorify/sdk/factory-settings";
import { workflowKey } from "@factorify/sdk/protocol";
import { DEFAULT_TRIES, supervisorIdOf } from "@factorify/supervisor/launch";
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { counted, sentence } from "../../platform/words";
import { startFactoryFor, stopFactoryFor } from "../factory-stops";
import { notify, type NotifyDeps } from "../notify";
import { resetRun } from "../reset-run";
import { type NEWS_DEPS, newsOf } from "./news";

/** The launch that a worker acts for. */
export interface Claimed {
  readonly workerId: string;
  readonly runId: string;
  readonly attempt: number;
}

interface Held {
  readonly factoryId: string;
  readonly factoryName: string;
  readonly supervisor: SupervisorSettings;
  readonly runId: string;
  readonly launchedAt: string;
}

const RANK = { tell: 0, stop: 1, fix: 2 } as const;
type May = keyof typeof RANK;
const WHAT: Readonly<Record<May, string>> = { tell: "tell people of something", stop: "stop the factory or start it", fix: "change the factory" };

const holding = (db: ControlPlaneSqlite, { workerId, runId, attempt: number }: Claimed, needs: May): Held | ControlPlaneError => {
  const run = findRunRow(db, runId);
  const launch = run && launchInput(run);
  if (!launch) return refuse("not_found", `Run "${runId}" is no supervisor at work`);
  if (!holdsRunLease(db, { runId, workerId, attempt: number, at: new Date().toISOString() })) {
    return refuse("conflict", `Worker "${workerId}" does not hold an active lease on run "${runId}"`);
  }
  if (pendingCancelRequest(db, runId)) return refuse("conflict", "The person has ended this launch. Do nothing more");
  const { factoryId, factoryName, supervisor } = launch;
  if (RANK[supervisor.may ?? "fix"] < RANK[needs]) return refuse("bad_request", `The supervisor of "${factoryId}" may not ${WHAT[needs]}: its settings say may: "${supervisor.may}"`);
  return { factoryId, factoryName, supervisor, runId, launchedAt: run.created_at };
};

/** The launch that the worker holds and its factory, or why it may not do this. */
const heldLaunch = (db: ControlPlaneSqlite, claimed: Claimed, needs: May): Effect.Effect<Held, ControlPlaneError> => inTransaction(db, (tx) => holding(tx, claimed, needs), "deferred");

/** What is new of the factory since the last look that came to its end. */
export const newsFor = (deps: Pick<ControlPlaneDeps, (typeof NEWS_DEPS)[number]>, claimed: Claimed) =>
  Effect.gen(function* () {
    const { factoryId, launchedAt } = yield* heldLaunch(deps.db.orm, claimed, "tell");
    const until = new Date().toISOString();
    const since = yield* attempt("get", () => lookedUntil(deps.db.orm, factoryId, until) ?? findSupervisor(deps.db.orm, factoryId)?.first_seen_at ?? launchedAt);
    return yield* newsOf(deps, factoryId, { since, until });
  });

const REMARKS = 50;

/** A run of the factory, or one that a run of it started, with where each of its files is. */
export const runFor = (deps: Pick<ControlPlaneDeps, "db" | "annotations" | "runReviews" | "runArtifacts">, claimed: Claimed, runId: string) =>
  Effect.gen(function* () {
    const { factoryId } = yield* heldLaunch(deps.db.orm, claimed, "tell");
    const isTheirs = yield* attempt("get", () => {
      const run = findRunRow(deps.db.orm, runId);
      const root = run?.root_run_id ? findRunRow(deps.db.orm, run.root_run_id) : undefined;
      return run?.factory_id === factoryId || root?.factory_id === factoryId;
    });
    const subject = isTheirs ? yield* deps.runReviews.subject(runId) : undefined;
    if (!subject) return yield* refuse("not_found", `The factory has no run "${runId}"`);
    const { run, review, steps, files, main } = subject;
    const uris = new Map((yield* deps.runArtifacts.listForRun(runId)).map(({ filename, uri }) => [filename, uri]));
    const { annotations: said } = yield* deps.annotations.list({ runId }, { limit: REMARKS });
    return {
      run,
      waitsAt: review?.name ?? null,
      steps,
      files: files.map((file) => ({ ...file, uri: uris.get(file.name) ?? null, isMain: main.some(({ name }) => name === file.name) })),
      said,
    };
  });

type NoticeDeps = NotifyDeps & Pick<ControlPlaneDeps, "db">;
type ActDeps = NoticeDeps & Pick<ControlPlaneDeps, "auditLog" | "instrumentation">;

/** Something that people are only told: it asks nothing of them. */
const report = (deps: NoticeDeps, { factoryId, runId }: Held, kind: string, title: string, detail: string) => notify(deps, { factoryId, runId, kind, title, detail, needsYou: false });

const HOW_BACK = "To take it back, write to its supervisor, or undo the commit and restart the worker.";

export const stopAsSupervisor = (deps: ActDeps, claimed: Claimed, reason: string) =>
  Effect.gen(function* () {
    const held = yield* heldLaunch(deps.db.orm, claimed, "stop");
    const { factoryId, runId, factoryName } = held;
    const { isNew, stop } = yield* stopFactoryFor(deps, { factoryId, reason, by: "supervisor", runId });
    if (isNew) yield* report(deps, held, "supervisor_stopped", `"${factoryName}" was stopped by its supervisor`, sentence(reason));
    return { byPerson: stop.by === "operator" };
  });

export const startAsSupervisor = (deps: ActDeps, claimed: Claimed) =>
  Effect.gen(function* () {
    const held = yield* heldLaunch(deps.db.orm, claimed, "stop");
    const { factoryId, factoryName, runId } = held;
    // The worker asks again when it did not hear the answer.
    const isStarted = yield* attempt("get", () => openStop(deps.db.orm, factoryId) === undefined && listStops(deps.db.orm, factoryId, 1)[0]?.started_by === "supervisor");
    if (isStarted) return;
    const { reason, changed } = yield* startFactoryFor(deps, { factoryId, by: "supervisor", runId });
    const detail = [`It was stopped: ${sentence(reason)}`, ...(changed === null ? ["Nothing in its code was changed."] : [`What was changed: ${sentence(changed)}`, HOW_BACK])].join(" ");
    yield* report(deps, held, "supervisor_started", `"${factoryName}" runs again`, detail);
  });

/** The workers beside the one that a launch is carried out next to, which gets what it changes. */
const othersThan = (db: ControlPlaneSqlite, { workerId: supervisor }: Claimed) => workerProcesses(db).filter(({ workerId }) => supervisorIdOf(workerId) !== supervisor);

/** Count a change that is about to be used. Answers how many more there may be for the problem it is about, and which other workers do not get it. */
export const recordChange = (deps: ActDeps & Pick<ControlPlaneDeps, "factoryDefinitions">, claimed: Claimed, { changeId, changed, commit }: { readonly changeId: string; readonly changed: string; readonly commit?: string | undefined }) =>
  Effect.gen(function* () {
    const done = yield* inTransaction(deps.db.orm, (tx) => {
      const held = holding(tx, claimed, "fix");
      if ("code" in held) return held;
      const { factoryId, supervisor, runId } = held;
      const tries = supervisor.tries ?? DEFAULT_TRIES;
      const tried = changesTried(tx, factoryId, runId);
      if (isChangeOnRecord(tx, factoryId, changeId)) return { held, left: Math.max(0, tries - tried) };
      if (tried >= tries) {
        return refuse("conflict", `You have loaded ${counted(tried, "change")} for this problem, which is as many as you may. Leave the factory stopped, and tell the person what you tried`);
      }
      const at = new Date().toISOString();
      const behind = othersThan(tx, claimed).flatMap(({ instanceId }) => instanceId ?? []);
      const words = changeInWords({ changed, commit });
      const { event } = appendFactoryEvent(
        tx,
        makeFactoryEventEnvelope({ eventType: "supervisor_change_loaded", actor: "supervisor", runId, factoryId, occurredAt: at, payload: { changeId, changed, commit: commit ?? null, behind: JSON.stringify(behind) } }),
      );
      return { held, left: tries - tried - 1, event, whileStopped: noteChange(tx, factoryId, words), words };
    });
    if (done.event) {
      const { held, event, words } = done;
      deps.instrumentation.announce(event);
      yield* deps.auditLog.record({ actor: "supervisor", action: "supervisor.changed", resourceType: "factory", resourceId: held.factoryId, detail: { changed: words, supervisorRunId: held.runId } });
      if (!done.whileStopped) yield* report(deps, held, "supervisor_changed", `The code of "${held.factoryName}" was changed by its supervisor`, `${sentence(words)} ${HOW_BACK}`);
      deps.bus.emit("supervisor.updated", { factoryId: held.factoryId });
    }
    const factory = yield* deps.factoryDefinitions.find(done.held.factoryId);
    const workflow = workflowKey({ name: factory?.workflow_name ?? "", version: factory?.workflow_version ?? 0 });
    const elsewhere = yield* attempt("all", () => othersThan(deps.db.orm, claimed).flatMap(({ workerId, workflows }) => (workflows.includes(workflow) ? [workerId] : [])));
    return { left: done.left, elsewhere };
  });

/** Why a run may not be sent back by a supervisor, or undefined when it may. */
const whyNotAgain = (db: ControlPlaneSqlite, factoryId: string, runId: string): ControlPlaneError | undefined => {
  const run = findRunRow(db, runId);
  if (run?.factory_id !== factoryId) return refuse("not_found", `The factory has no run "${runId}"`);
  const stop = openStop(db, factoryId);
  if (stop?.stopped_by === "operator") return refuse("conflict", "A person stopped the factory, so nothing of it is made again until they start it");
  if (run.human_verdict === "good") return refuse("conflict", `A person said that run "${runId}" is good, so it stays as it is`);
  if (listExternalRefs(db, { runId, limit: 100 }).some(({ superseded_at }) => superseded_at === null)) {
    return refuse("conflict", `What run "${runId}" made is published, so making it again would publish it twice. Choose another run that shows the same problem`);
  }
  const sentBack = lastSentBackBy(db, factoryId, "supervisor");
  const before = sentBack === undefined ? undefined : findRunRow(db, sentBack);
  // After another change the stop lets it through no more, so nothing would ever come of it.
  const isHeld = before?.status === "queued" && stop !== undefined && isHeldBy(stop, before);
  if (before && !isMade(before) && !isHeld) return refuse("conflict", `Run "${before.id}" is being made again already (${before.status}). See what comes of it first`);
  return isMade(run) || (isHeld && runId === before.id)
    ? undefined
    : refuse("conflict", `Run "${runId}" is under way (${run.status}), so leave it be. Choose one that has ended or waits for a person`);
};

/** Send a run back to the step that went wrong, and let it through while the factory is stopped. */
export const makeAgain = (deps: ActDeps, claimed: Claimed, { run, fromStep, note }: { readonly run: string; readonly fromStep: string; readonly note: string }) =>
  Effect.gen(function* () {
    const { factoryId, events, queueId } = yield* inTransaction(deps.db.orm, (tx) => {
      const held = holding(tx, claimed, "fix");
      if ("code" in held) return held;
      const refusal = whyNotAgain(tx, held.factoryId, run);
      if (refusal) return refusal;
      const planned = planRunReset(tx, { runId: run, toStage: fromStep, invalidateDownstream: true });
      if (!planned.ok) return refuse(planned.code, planned.message);
      const events = resetRun(tx, planned.plan, { mode: "make_again", actor: "supervisor", at: new Date().toISOString(), note, set: { priority: "high" } });
      if ("code" in events) return events;
      tryAgainWith(tx, held.factoryId, run);
      return { factoryId: held.factoryId, queueId: planned.plan.queueId, events };
    });
    for (const event of events) deps.instrumentation.announce(event);
    yield* deps.auditLog.record({ actor: "supervisor", action: "run.made_again", resourceType: "run", resourceId: run, detail: { fromStep, note, supervisorRunId: claimed.runId } });
    deps.bus.emit("run.resumed", { runId: run, fromStage: fromStep });
    deps.bus.emit("queue.pushed", { queueId, count: 1 });
    deps.bus.emit("supervisor.updated", { factoryId });
  });

/** The kind of notification that an agent writes itself. */
export const MESSAGE = "supervisor_message";

/** Put what the agent has to say into the list of notifications: the same words once an hour. */
export const tellPerson = (deps: NoticeDeps, claimed: Claimed, { title, detail, needsThem }: { readonly title: string; readonly detail: string; readonly needsThem: boolean }) =>
  Effect.gen(function* () {
    const { factoryId, runId } = yield* heldLaunch(deps.db.orm, claimed, "tell");
    yield* notify(deps, {
      factoryId,
      runId,
      kind: MESSAGE,
      title,
      detail,
      needsYou: needsThem,
      once: { key: `supervisor_message:${factoryId}:${sha256Hex(JSON.stringify([title, detail, needsThem]))}`, minutes: 60 },
    });
  });
