/**
 * Proves the engine and a journal by random histories. A seed makes a workflow and what goes wrong while it
 * is carried out: workers that die at any moment, leases that run out under a worker that goes on, calls
 * that are lost or repeated, answers that come early, late or twice or do not fit, reviewers who send the run
 * back. It has to end as it does undisturbed, and what the checks below ask for has to hold after everything that happens.
 *
 * Time stands still but where a history lets it pass, and how long things take is counted in turns of the
 * scheduler, so a seed gives the same history each time.
 *
 * Names are never used twice, and handlers always end.
 */
import { Clock, Config, Effect } from "effect";
import { type ApprovalRule, openMemoryTrial } from "../testing";
import { carryOut, ENDED, HANGS, type History, type HistoryEnd, type OpenHistoryTrial, same } from "./carry-out/testing";
import { makeDice } from "./dice";
import { makeProgram, print, smaller } from "./program";
import { makeTroubles } from "./troubles";

export type { OpenHistoryTrial } from "./carry-out/testing";

const RULES = [{}, {}, { approvalMode: "auto_approve" }, { approvalMode: "auto_approve", autoApproveMinScore: 90 }, { approvalMode: "review_after" }] as const satisfies ReadonlyArray<ApprovalRule>;

const printHistory = ({ seed, rule, program, writtenWith, troubles }: History): string =>
  [
    `seed ${seed}, approval ${JSON.stringify(rule)}, written with the primitives of ${writtenWith}`,
    print(program, "  "),
    ...troubles.map(({ what, at, pick, fatal }) => `  from moment ${at}: ${what} (${pick}${fatal ? ", even at the last try" : ""})`),
  ].join("\n");

/** The journal in memory, open to be looked at. */
export const openMemoryHistory: OpenHistoryTrial = (rule) =>
  Effect.map(openMemoryTrial(rule), ({ memory, ...trial }) => ({
    ...trial,
    look: Effect.sync(() => {
      const status = memory.status();
      const waits = memory.waitingFor();
      const entries = memory.entries().map(({ name, kind, startedSeq, finishedSeq, outcome }) => ({ name, kind, startedSeq, finishedSeq, outcome }));
      return {
        status,
        // It drops what an ended run left unfinished when the run is resumed.
        entries: ENDED.includes(status) ? entries.filter(({ outcome }) => outcome) : entries,
        pendingReviews: entries.flatMap(({ name, kind, outcome }) => (kind === "review" && !outcome && waits.includes(name) ? [name] : [])),
      };
    }),
    stray: Effect.succeed([]),
    audit: Effect.succeed([]),
    ledger: Effect.undefined,
  }));

/** A history with how it ends undisturbed. */
interface Prepared extends History {
  readonly calm: HistoryEnd;
}
const prepare = (history: History): Effect.Effect<Prepared> =>
  Effect.map(carryOut(openMemoryHistory, { ...history, troubles: [] }), (calm) => ({ ...history, calm }));

/** What is wrong with a history: what did not hold on the way, or an end that is not the undisturbed one. */
const judge = (open: OpenHistoryTrial, { calm, ...history }: Prepared) =>
  Effect.gen(function* () {
    const end = yield* carryOut(open, history);
    const compared = calm.comparable && end.comparable;
    const ends = ({ status, outcome }: HistoryEnd) => ({ status, outcome });
    const wrong = [
      ...calm.wrong.map((what) => `undisturbed: ${what}`),
      ...end.wrong,
      ...(compared && end.wrong.length === 0 && !same(ends(end), ends(calm)) ? [`it ended as ${JSON.stringify(ends(end))}, and undisturbed as ${JSON.stringify(ends(calm))}`] : []),
    ];
    return { wrong, compared, end };
  });

const makeHistory = (seed: number): Effect.Effect<Prepared> => {
  const dice = makeDice(seed);
  const history = prepare({ seed, writtenWith: dice.pick(["the SDK", "Effect", "Effect, with Activity.retry"]), rule: dice.pick(RULES), program: makeProgram(dice), troubles: [] });
  return Effect.map(history, (made) => ({ ...made, troubles: makeTroubles(dice, made.calm.moments) }));
};

/** Leave out one thing at a time for as long as it still goes wrong, and for a minute at most. */
const shorten = (open: OpenHistoryTrial, history: Prepared): Effect.Effect<Prepared> =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + 60_000;
    let least = history;
    while (true) {
      const shorter = [
        ...least.troubles.map((gone) => Effect.succeed({ ...least, troubles: least.troubles.filter((each) => each !== gone) })),
        ...smaller(least.program).map((program) => prepare({ ...least, program })),
      ];
      let found: Prepared | undefined;
      for (const make of shorter) {
        if ((yield* Clock.currentTimeMillis) > until) return least;
        const each = yield* make;
        if ((yield* judge(open, each)).wrong.length === 0) continue;
        found = each;
        break;
      }
      if (!found) return least;
      least = found;
    }
  });

/** How failures that are alike are told apart from others: by their words, without names and numbers. */
const kindOf = (wrong: ReadonlyArray<string>) => (wrong[0] ?? "").replaceAll(/\{.*\}|"[^"]*"|\b[a-z]?\d+[\w.#-]*/g, "_");

const wholeFromEnv = (name: string, otherwise: number) => Effect.orDie(Config.withDefault(Config.Int(name), otherwise));

/**
 * Try this many seeds from 1 on, unless `HISTORIES` and `FIRST_SEED` in the environment say otherwise. Answers
 * with one shortened history for each kind of failure, ready to print, and with nothing when all is well.
 * `file` is the test that asks.
 */
export const searchHistories = (open: OpenHistoryTrial, normally: number, file: string) =>
  Effect.gen(function* () {
    const first = yield* wholeFromEnv("FIRST_SEED", 1);
    const count = yield* wholeFromEnv("HISTORIES", normally);
    const failures = new Map<string, string>();
    let compared = 0;
    for (let seed = first; seed < first + count; seed += 1) {
      const history = yield* makeHistory(seed);
      const result = yield* judge(open, history);
      if (result.compared) compared += 1;
      const kind = kindOf(result.wrong);
      if (result.wrong.length === 0 || failures.has(kind) || failures.size >= 20) continue;
      const least = yield* shorten(open, history);
      const { wrong, end } = yield* judge(open, least);
      failures.set(kind, [...wrong, "", printHistory(least), ...end.trace, `Repeat it: FIRST_SEED=${seed} HISTORIES=1 pnpm exec vitest run ${file}`].join("\n"));
      // Every other one that hangs would take its time as well.
      if (result.wrong.some((each) => each.includes(HANGS))) break;
    }
    // With too few ends to compare, a search proves little.
    if (failures.size === 0 && count >= 50 && compared < count / 2) failures.set("compared", `Only ${compared} of ${count} histories have an end to compare`);
    return [...failures.values()].join("\n\n");
  });
