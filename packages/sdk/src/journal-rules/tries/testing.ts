/** The rules for an activity that was tried more than once: each try has an entry of its own, and to a person they are one. */
import { Effect } from "effect";
import type { RunJournal } from "../../journal";
import { noteName, tryName } from "../../protocol";
import { done, failed, finish, type JournalRule, namesIn, ok, putDown, start } from "../trial/testing";

export const tryRules: ReadonlyArray<JournalRule> = [
  {
    rule: "the tries of an activity are one place: a run that is sent back to any of them begins with the first, and each is told of it until one finishes well",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const told = (journal: RunJournal, name: string) => Effect.map(start(journal, name), (reply) => (reply.next === "run" ? (reply.feedback ?? "nothing") : reply.next));
      const secondTry = Effect.fnUntraced(function* (journal: RunJournal, value: string) {
        const first = yield* told(journal, "text");
        yield* finish(journal, "text", failed("no_idea"));
        const second = yield* told(journal, tryName("text", 2));
        yield* done(journal, noteName("text", "job"), value);
        yield* finish(journal, tryName("text", 2), ok(value));
        return [first, second];
      });
      let run = yield* trial.claim;
      yield* done(run, "write");
      same(yield* secondTry(run, "one"), ["nothing", "nothing"]);
      yield* putDown(run, "ok");
      yield* trial.sendBack("ok", tryName("text", 2), "warmer");
      run = yield* trial.claim;
      same(namesIn(yield* run.open), ["write", noteName("text", "job")], "what a later try noted is kept as well");
      const warmer = { step: "text", note: "warmer", previous: "one" };
      same(yield* secondTry(run, "two"), [warmer, warmer]);
      yield* putDown(run, "ok");
      yield* trial.sendBack("ok", "text", "shorter");
      run = yield* trial.claim;
      const shorter = { step: "text", note: "shorter", previous: "two" };
      same(yield* secondTry(run, "three"), [shorter, shorter]);
      yield* putDown(run, "ok");
      yield* trial.sendBack("ok", "write", "new topic");
      run = yield* trial.claim;
      yield* done(run, "write");
      same(yield* secondTry(run, "four"), ["nothing", "nothing"], "after a later try finished well");
    }),
  },
  {
    rule: "a failed run that is run again keeps a try that failed when a later one finished well, and begins with the first where none did",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      const fail = (name: string) => Effect.andThen(start(run, name), finish(run, name, failed("no_room")));
      yield* fail("draw");
      yield* fail(tryName("draw", 2));
      yield* done(run, tryName("draw", 3));
      yield* fail("send");
      yield* fail(tryName("send", 2));
      yield* run.finish({ outcome: failed("no_room") });
      yield* trial.rerun;
      same(namesIn(yield* (yield* trial.claim).open), ["draw", "draw#2", "draw#3"]);
    }),
  },
];
