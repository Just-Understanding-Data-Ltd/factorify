/** What is new of a factory, and how it stands: what its supervisor is told at each look, and what decides whether there is anything to look at. */
import { lastFindings } from "@domains/bandit-arms";
import { asksWithin, lastLooks, openStop, trialOf } from "@domains/factories";
import { findRun, madeWithin, runsByStatus, runsUnderWay, type Span } from "@domains/factory-runs";
import { attempt, type ControlPlaneError } from "@factorify/runtime";
import type { News } from "@factorify/supervisor/launch";
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { oneLine, statusInWords } from "../../platform/words";
import { diagnoseRun } from "../diagnosis/run-diagnosis";

/** The most that is told of each kind. Of the runs that were made, it is said how many there were in all. */
const MOST = 20;
const LOOKS_BEFORE = 5;

const TRIAL_DEPS = ["db", "configStore", "dispatch", "workerRegistry", "instrumentation"] as const;
export const NEWS_DEPS = [...TRIAL_DEPS, "annotations"] as const;

/** The run that a supervisor sent back while it keeps the factory stopped, as long as no worker has taken it up, with what is in its way. */
export const trialInLine = (deps: Pick<ControlPlaneDeps, (typeof TRIAL_DEPS)[number]>, factoryId: string) =>
  Effect.gen(function* () {
    const run = yield* attempt("get", () => {
      const stop = openStop(deps.db.orm, factoryId);
      const trial = stop?.stopped_by === "supervisor" ? trialOf(deps.db.orm, stop) : undefined;
      return trial?.status === "queued" ? findRun(deps.db.orm, trial.runId) : undefined;
    });
    return run && { run, findings: (yield* diagnoseRun(deps, run)).findings };
  });

export const newsOf = (deps: Pick<ControlPlaneDeps, (typeof NEWS_DEPS)[number]>, factoryId: string, span: Span): Effect.Effect<News, ControlPlaneError> =>
  Effect.gen(function* () {
    const { orm } = deps.db;
    const { annotations: remarks } = yield* deps.annotations.list({ factoryId, within: span }, { limit: MOST });
    const waits = yield* trialInLine(deps, factoryId);
    return yield* attempt("read what is new of a factory", (): News => {
      const made = madeWithin(orm, factoryId, span);
      const statuses = runsByStatus(orm, factoryId);
      const stop = openStop(orm, factoryId);
      const trial = stop && trialOf(orm, stop);
      return {
        ...span,
        asked: asksWithin(orm, factoryId, span),
        before: lastLooks(orm, factoryId, LOOKS_BEFORE, span.until).map(({ until, found }) => ({ at: until, found })),
        made: made.slice(0, MOST).map(({ id: run, title, status, at, score, error }) => {
          const said = error === null ? lastFindings(orm, run) : oneLine(error);
          return { run, title, status: statusInWords(status), at, ...(score === null ? {} : { score }), ...(said === undefined ? {} : { said }) };
        }),
        madeInAll: made.length,
        remarks: remarks.map(({ runId: run, runTitle: title, createdAt: at, verdict, note, tags }) => ({
          run,
          title,
          at,
          verdict,
          note: [note ?? "", ...tags.map((tag) => `#${tag}`)].filter((each) => each !== "").join(" "),
        })),
        underWay: runsUnderWay(orm, factoryId, MOST).map(({ id: run, ...rest }) => ({ run, ...rest })),
        queued: statuses.get("queued") ?? 0,
        waitForAPerson: statuses.get("waiting-human-review") ?? 0,
        ...(stop
          ? {
              stopped: {
                by: stop.stopped_by === "supervisor" ? ("you" as const) : ("person" as const),
                reason: stop.reason,
                at: stop.stopped_at,
                ...(stop.changed === null ? {} : { changed: stop.changed }),
                ...(trial ? { madeAgain: { run: trial.runId, status: statusInWords(trial.status), ...(waits ? { waitsBecause: waits.findings.map(({ text }) => text).join(" ") } : {}) } } : {}),
              },
            }
          : {}),
      };
    });
  });
