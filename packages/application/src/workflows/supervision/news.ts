/** What is new of a factory, and how it stands: what its supervisor is told at each look, and what decides whether there is anything to look at. */
import { lastFindings } from "@domains/bandit-arms";
import { asksWithin, lastLooks, openStop, trialOf } from "@domains/factories";
import { madeWithin, runsByStatus, runsUnderWay, type Span } from "@domains/factory-runs";
import { attempt, type ControlPlaneError } from "@factorify/runtime";
import type { News } from "@factorify/supervisor/launch";
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../../platform/use-case";
import { oneLine } from "../../platform/words";

/** The most that is told of each kind. Of the runs that were made, it is said how many there were in all. */
const MOST = 20;
const LOOKS_BEFORE = 5;

const STATUS_WORDS: Readonly<Record<string, string>> = { "waiting-human-review": "waits for a person", timed_out: "timed out" };
const inWords = (status: string): string => STATUS_WORDS[status] ?? status;

export const newsOf = ({ db: { orm }, annotations }: Pick<ControlPlaneDeps, "db" | "annotations">, factoryId: string, span: Span): Effect.Effect<News, ControlPlaneError> =>
  Effect.gen(function* () {
    const { annotations: remarks } = yield* annotations.list({ factoryId, within: span }, { limit: MOST });
    return yield* attempt("read what is new of a factory", (): News => {
      const made = madeWithin(orm, factoryId, span);
      const statuses = runsByStatus(orm, factoryId);
      const stop = openStop(orm, factoryId);
      const trial = stop && trialOf(orm, stop);
      return {
        ...span,
        asked: asksWithin(orm, factoryId, span),
        before: lastLooks(orm, factoryId, LOOKS_BEFORE).map(({ until, found }) => ({ at: until, found })),
        made: made.slice(0, MOST).map(({ id: run, title, status, at, score, error }) => {
          const said = error === null ? lastFindings(orm, run) : oneLine(error);
          return { run, title, status: inWords(status), at, ...(score === null ? {} : { score }), ...(said === undefined ? {} : { said }) };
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
                ...(trial ? { madeAgain: { run: trial.runId, status: inWords(trial.status) } } : {}),
              },
            }
          : {}),
      };
    });
  });
