/** `factorify watch`: what happens to a run until it is over, or everything that happens. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { CLOSING_EVENTS, type RunDiagnosis, RunDiagnosisSchema } from "@factorify/application/control-plane/schemas";
import { Effect, Option } from "effect";
import { tooOld } from "../control-plane";
import { type Command, type CommandContext, type CommandResult, printed } from "./command";
import { describeFindings, headOf } from "./diagnose";
import { makeEventFeed, type PlaneEvent } from "./event-feed";
import { ALL_EVENTS, dayOf, ofRun, ofTheRest, RUN_EVENTS, timeOf } from "./event-lines";
import { findRun, isOver } from "./runs";

/** After these a run may be over. */
const ENDINGS: ReadonlySet<string> = new Set(Object.values(CLOSING_EVENTS).flat());

/** After these it is put down until something from outside comes. */
const isPutDown = ({ eventType, payload }: PlaneEvent): boolean => eventType === "approval_requested" || (eventType === "run_transitioned" && payload["toStatus"] === "sleeping");

/** Prints lines with the time of day, and the day itself whenever it is another one than on the line before. */
const makeDiary = (print: CommandContext["print"]) => {
  let day = dayOf(Date.now());
  return (at: string, line: string): void => {
    if (dayOf(at) !== day) {
      day = dayOf(at);
      print(day);
    }
    print(`${timeOf(at)}  ${line}`);
  };
};

const asJson = (event: PlaneEvent): string => JSON.stringify(event);

const watchRun = Effect.fnUntraced(function* (typed: string, { plane, print }: CommandContext, json: boolean) {
  const { run } = (yield* findRun(plane, typed)).value;
  const feed = makeEventFeed(plane, { types: RUN_EVENTS, runId: run.id });
  const note = makeDiary(print);
  const tell = (event: PlaneEvent): void => {
    if (json) return print(asJson(event));
    const line = ofRun(event);
    if (line !== undefined) note(event.occurredAt, line);
  };
  let toldLast = "";
  const tellWhere = (now: RunDiagnosis): void => {
    const where = describeFindings(now);
    if (json || where === toldLast) return;
    toldLast = where;
    print(`\n${where}\n`);
  };
  const ask = Effect.map(plane.askAs(cp.runs.diagnoseRun, { runId: run.id }, RunDiagnosisSchema), ({ value }) => value);
  const ifOver = (now: RunDiagnosis): Option.Option<RunDiagnosis> => (isOver(now.run) ? Option.some(now) : Option.none());

  if (!json) print(headOf(run));
  const ended = yield* feed.listen({
    say: json ? () => undefined : print,
    listening: Effect.gen(function* () {
      // Asked before the log is read: when the run is over by now, the log has how it ended.
      const before = yield* ask;
      const events = yield* feed.missed;
      for (const event of events) tell(event);
      if (isOver(before.run)) return Option.some(before);
      const now = events.some(({ eventType }) => ENDINGS.has(eventType)) ? yield* ask : before;
      if (!isOver(now.run)) tellWhere(now);
      return ifOver(now);
    }),
    happened: (event) => {
      tell(event);
      if (!ENDINGS.has(event.eventType) && !isPutDown(event)) return Effect.succeedNone;
      return Effect.map(ask, (now) => {
        if (!isOver(now.run) && isPutDown(event)) tellWhere(now);
        return ifOver(now);
      });
    },
  });
  const exitCode = ended.run.status === "passed" ? 0 : 1;
  return json ? { exitCode, stdout: "", stderr: "" } : printed(`\n${describeFindings(ended)}`, exitCode);
});

const watchEverything = Effect.fnUntraced(function* ({ plane, print }: CommandContext, json: boolean) {
  const { version } = (yield* plane.ask(cp.admin.checkHealth, {})).value;
  // One that cannot say its version is too old to be followed.
  if (version === undefined) return yield* tooOld(plane.baseUrl);
  const feed = makeEventFeed(plane, { types: ALL_EVENTS });
  yield* feed.passOver;
  if (!json) print(`Following everything at ${plane.baseUrl}. Ctrl-C ends that.`);
  const note = makeDiary(print);
  const titles = new Map<string, string>();
  /** A run's title, or nothing when it cannot be had now: that is no reason to keep an event back. */
  const titleOf = (runId: string, { payload }: PlaneEvent) =>
    Effect.gen(function* () {
      const known = titles.get(runId) ?? payload["title"];
      const title = typeof known === "string" ? known : (yield* plane.askAs(cp.runs.diagnoseRun, { runId }, RunDiagnosisSchema)).value.run.title;
      titles.set(runId, title);
      return `  "${title}"`;
    }).pipe(Effect.orElseSucceed(() => ""));
  const tell = Effect.fnUntraced(function* (event: PlaneEvent) {
    if (json) return print(asJson(event));
    const { runId, occurredAt } = event;
    const ofARun = ofRun(event);
    const rest = ofTheRest(event);
    if (ofARun !== undefined && runId !== null) note(occurredAt, `${runId}${yield* titleOf(runId, event)}  ${ofARun}`);
    if (rest !== undefined) note(occurredAt, rest);
  });
  return yield* feed.listen<CommandResult>({
    say: json ? () => undefined : print,
    listening: feed.missed.pipe(Effect.flatMap(Effect.forEach(tell, { discard: true })), Effect.as(Option.none())),
    happened: (event) => Effect.as(tell(event), Option.none()),
  });
});

export const watch: Command = {
  usage: [
    "Usage: factorify watch [<run>] [--json]",
    "",
    "With a run's id, or the beginning of one: what happened to it and what happens, until it is over.",
    "It ends with 0 when the run passed, and with 1 when it did not.",
    "Without one: everything that happens from now on, until Ctrl-C.",
    "It carries on when the control plane restarts. With --json it prints each event as a line of JSON.",
  ],
  takes: { words: [0, 1], values: [], switches: ["json"] },
  run: ({ words: [typed], switches }, context) => (typed === undefined ? watchEverything(context, switches.has("json")) : watchRun(typed, context, switches.has("json"))),
};
