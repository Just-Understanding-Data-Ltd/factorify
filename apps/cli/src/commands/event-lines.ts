/** What an event is to a person who follows runs, in a line. */
import { counted, dollars, duration, endedBy, errorText, gigabytes, loweredBy, oneLine } from "@factorify/application/control-plane/schemas";
import { Option } from "effect";
import type { PlaneEvent } from "./event-feed";
import { decodeNames } from "./json-text";

const TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
/** Swedish writes a date as 2026-12-31. */
const DAY = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit" });

/** The time of day here, and which day that is. */
export const timeOf = (at: string): string => TIME.format(new Date(at));
export const dayOf = (at: string | number): string => DAY.format(new Date(at));

const textIn = ({ payload }: PlaneEvent, field: string): string | undefined => {
  const value = payload[field];
  return typeof value === "string" ? value : undefined;
};
const numberIn = ({ payload }: PlaneEvent, field: string): number => {
  const value = payload[field];
  return typeof value === "number" ? value : 0;
};

const because = (why: string | undefined): string => (why === undefined ? "" : `: ${oneLine(why)}`);

const failure = (event: PlaneEvent): string => errorText(textIn(event, "errorMessage"), textIn(event, "errorSignature"));

const stopped =
  (verb: string) =>
  (event: PlaneEvent): string => {
    const { who, why } = endedBy(event.actor, { reason: textIn(event, "reason"), requestedBy: textIn(event, "requestedBy"), requestReason: textIn(event, "requestReason") });
    return `${who} ${verb} it${because(why)}`;
  };

const retries = (event: PlaneEvent): string => {
  const at = textIn(event, "notBefore") ?? event.occurredAt;
  const when = dayOf(at) === dayOf(event.occurredAt) ? timeOf(at) : `${timeOf(at)} on ${dayOf(at)}`;
  return `tries again at ${when}: ${failure(event)}`;
};

/** Why a run that was put down goes on. */
const goesOn = (event: PlaneEvent): string => {
  switch (textIn(event, "reason")) {
    case "timer_due":
      return "goes on: its time has come";
    case "signal_received":
      return `goes on: ${event.actor} sent the signal`;
    case "child_ended":
      return "goes on: its child run is over";
    default:
      return "goes on";
  }
};

const CHILD_ENDED: Readonly<Record<string, string>> = {
  rejected: "was rejected",
  cancelled: "was cancelled",
  terminated: "was terminated",
  timed_out: "ran out of time",
};

type Line = (event: PlaneEvent) => string | undefined;

/** A step into another state that has no event of its own. A review asked for and decided has: nothing is said of it here. */
const moved: Line = (event) => {
  const { stageId, workerId } = event;
  switch (textIn(event, "kind")) {
    case "sleep":
      return `waits for "${stageId}"`;
    case "wake":
      return goesOn(event);
    case "complete":
      return retries(event);
    case "reclaim":
      return `is queued again: ${workerId} went away`;
    case "release": {
      const reason = textIn(event, "reason");
      if (reason === "wait_answered") return undefined;
      if (reason === "provider_at_reserve") return `waits at "${stageId}": only the reserve of its agent is left`;
      if (reason === "spend_cap_reached") return `is put off: today's spend cap leaves too little for "${stageId}"`;
      return reason === "step_needs_another_worker" ? `is handed on: "${stageId}" needs another worker` : `is queued again: ${workerId} let go of it`;
    }
    default:
      return undefined;
  }
};

/** How long a step had taken, and what it had cost if anything. */
const took = (event: PlaneEvent): string => {
  const cost = dollars(numberIn(event, "costMillicents"));
  return `after ${duration(numberIn(event, "durationMs"))}${cost === dollars(0) ? "" : `, for ${cost}`}`;
};
const stepDone: Line = (event) => {
  if (event.payload["ok"] === false) return `"${event.stageId}" failed ${took(event)}: ${failure(event)}`;
  return `"${event.stageId}" is done ${took(event)}${event.payload["rubricScore"] == null ? "" : `: it scored ${numberIn(event, "rubricScore")}`}`;
};

/** What happens to a run, as what follows its name. Events of one moment are told in this order. */
const OF_A_RUN: Readonly<Record<string, Line>> = {
  run_created: (event) => {
    const parent = textIn(event, "parentRunId");
    return parent === undefined ? `queued in "${event.queueId}"` : `started by ${parent}`;
  },
  run_reset: (event) => `${event.actor} has it go on from "${textIn(event, "toStage")}"`,
  run_claimed: ({ workerId }) => `${workerId} takes it`,
  run_stage_started: ({ stageId }) => `"${stageId}" starts`,
  run_stage_completed: stepDone,
  run_stage_stopped: (event) => `"${event.stageId}" was stopped ${took(event)}`,
  replay_diverged: (event) => `started "${event.stageId}" and left out "${textIn(event, "insteadOf")}", which it had finished: its workflow was changed`,
  child_workflow_started: (event) => `starts the run ${textIn(event, "childRunId")}`,
  child_workflow_completed: (event) => `its child run ${textIn(event, "childRunId")} passed`,
  child_workflow_failed: (event) => `its child run ${textIn(event, "childRunId")} ${CHILD_ENDED[textIn(event, "childStatus") ?? ""] ?? "failed"}`,
  approval_requested: ({ stageId }) => `waits for a person to decide "${stageId}"`,
  approval_resolved: (event) => {
    const decision = textIn(event, "decision");
    // A rejection ends the run, and that event says who did it.
    return decision === "approved" ? `${event.actor} approved it` : decision === "rewind" ? `${event.actor} sent it back` : undefined;
  },
  workflow_signal_sent: (event) =>
    // It woke the run, and that event says so.
    event.payload["matchedWaiter"] === true && textIn(event, "nextRunStatus") === "queued" ? undefined : `${event.actor} sent it the signal "${textIn(event, "signalName")}"`,
  workflow_signal_refused: (event) => `sets aside the signal "${textIn(event, "signalName")}" that ${event.actor} sent early, which does not fit: ${oneLine(textIn(event, "reason") ?? "")}`,
  run_transitioned: moved,
  signals_unused: (event) => `never used the signals ${Option.getOrElse(decodeNames(event.payload["signals"]), () => []).join(", ")}`,
  run_cancel_requested: (event) => `${event.actor} asked to cancel it${because(textIn(event, "reason"))}`,
  run_passed: () => "passed",
  run_failed: (event) => `failed: ${failure(event)}`,
  run_dead_lettered: ({ workerId }) => `failed: ${workerId} went away, and that was its last attempt`,
  run_rejected: ({ actor }) => `${actor} rejected it`,
  run_cancelled: stopped("cancelled"),
  run_terminated: stopped("terminated"),
  run_timed_out: () => "ran out of time",
};

/** What a clean-up of a machine came to, as the end of a sentence. */
const cleanedUp = (event: PlaneEvent, what: string, hasBytes: boolean): string => {
  const why = textIn(event, "why");
  if (textIn(event, "status") !== "passed") return `did not finish${why === undefined ? "." : `: ${oneLine(why)}`}`;
  if (textIn(event, "refused") !== undefined) return `removed nothing: ${oneLine(why ?? "")}`;
  const [count, bytes] = event.payload["applied"] === true ? [numberIn(event, "removedCount"), numberIn(event, "removedBytes")] : [numberIn(event, "plannedCount"), numberIn(event, "plannedBytes")];
  const size = hasBytes ? ` (${gigabytes(bytes)})` : "";
  return event.payload["applied"] === true ? `removed ${counted(count, what)}${size}.` : `only planned: ${counted(count, what)}${size} could go.`;
};

/** What happens besides, as a sentence. */
const OF_THE_REST: Readonly<Record<string, Line>> = {
  andon_triggered: (event) => `The queue "${event.queueId}" runs one at a time until one passes or waits for a person: ${counted(numberIn(event, "failures"), "run")} in a row failed with ${textIn(event, "signature")}.`,
  queue_limit_changed: (event) => {
    const [from, to] = [numberIn(event, "from"), numberIn(event, "to")];
    const signal = textIn(event, "signal");
    return to < from
      ? `The queue "${event.queueId}" runs at most ${to} at a time now, not ${from}${signal === undefined ? "" : `, because of ${loweredBy(signal)}`}.`
      : `The queue "${event.queueId}" runs up to ${to} at a time again.`;
  },
  queue_paused: ({ queueId }) => `The queue "${queueId}" is paused.`,
  queue_resumed: ({ queueId }) => `The queue "${queueId}" goes on.`,
  queue_draining: ({ queueId }) => `The queue "${queueId}" takes nothing new.`,
  worker_registered: (event) => `The worker ${event.workerId} (${textIn(event, "hostSlug")}) is online.`,
  worker_drained: ({ workerId }) => `The worker ${workerId} takes nothing new.`,
  worker_resumed: ({ workerId }) => `The worker ${workerId} takes runs again.`,
  worker_deregistered: (event) => {
    const runs = numberIn(event, "releasedRuns");
    return `The worker ${event.workerId} stopped${runs > 0 ? ` and let go of ${counted(runs, "run")}` : ""}.`;
  },
  worker_reclaimed: (event) => {
    const gone = numberIn(event, "offlineCount");
    return gone > 0 ? `${counted(gone, "worker")} went away.` : undefined;
  },
  backup_completed: () => "A copy of the database was saved.",
  disk_cleanup_ended: (event) => `The clean-up of the disk of ${textIn(event, "host")} ${cleanedUp(event, "place", true)}`,
  worktree_cleanup_ended: (event) => `The clean-up of the worktrees of ${textIn(event, "host")} ${cleanedUp(event, "worktree", false)}`,
};

export const RUN_EVENTS: ReadonlyArray<string> = Object.keys(OF_A_RUN);
export const ALL_EVENTS: ReadonlyArray<string> = [...RUN_EVENTS, ...Object.keys(OF_THE_REST)];

/** What an event says of its run, or undefined when it says nothing of one, or nothing that another event does not. */
export const ofRun: Line = (event) => OF_A_RUN[event.eventType]?.(event);
export const ofTheRest: Line = (event) => OF_THE_REST[event.eventType]?.(event);
