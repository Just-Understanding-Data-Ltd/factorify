import { waitsForYou } from "@domains/audit/api";
import { findSupervisor, listLaunches, noteChange, saveSupervisor } from "@domains/factories";
import { describe, expect, it } from "@effect/vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import { Effect } from "effect";
import { cancelRun } from "../../features/runs/run-control";
import { listAlerts } from "../../features/studio/use-cases";
import { failureCode } from "../../platform/testing";
import { makeRunAgain, tellPerson, turnSupervisor } from "../../features/supervisors/use-cases";
import { startFactoryFor, stopFactoryFor } from "../factory-stops";
import { failed, later, ok, reopen, t, useWorkflowTest } from "../run-workflow/testing";
import { noteAsk } from "./launching";
import { addKeeper, begin, carryOut, film, inputOf, launches, loadBooks, loadFilms, looked, MINUTE, newest, openFilms, SUPERVISOR, sweep, sweepAfter, talk, withoutSupervisor } from "./testing";

useWorkflowTest();

const row = () => findSupervisor(t.db.orm, "films");
const statuses = () => launches().map(({ status }) => status);
const kill = (reason?: string) => cancelRun.run(t.deps, { runId: newest(), ...(reason === undefined ? {} : { reason }) });
const ask = (message = "") => Effect.suspend(() => noteAsk(t.deps, "films", message, new Date()));
const told = () => listAlerts.run(t.deps, { factoryId: "films" }).pipe(Effect.map(({ alerts }) => alerts.map(({ title, detail, needs_you }) => ({ title, detail, needsYou: needs_you === 1 }))));
const stopIt = () => stopFactoryFor(t.deps, { factoryId: "films", reason: "The captions run into each other", by: "supervisor", runId: newest() });

describe("a supervisor that is due", () => {
  // @spec INV-WF-113
  it.effect("is started with what it was set to, for as long as there is something new to look at", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one", { score: 90 });
    yield* sweepAfter(29);
    expect(launches()).toEqual([]);
    yield* sweepAfter(1);
    expect(statuses()).toEqual(["queued"]);
    expect(inputOf(newest())).toMatchObject({ payload: { factoryId: "films", factoryName: "Films", supervisor: SUPERVISOR } });
    expect(inputOf(newest())).not.toMatchObject({ payload: { cutShort: {} } });
    yield* carryOut();

    // Nothing was made since, so nobody is paid to say so.
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["passed"]);
    expect(row()?.not_started).toBe("Nothing is new since the last look");
    yield* film("two");
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["queued", "passed"]);
    expect(row()?.not_started).toBeNull();
  }));

  // @spec INV-WF-113
  it.effect("is left alone while it is at work, and started again at the next time after that", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const attempt = yield* begin();
    yield* film("two");
    for (let quarter = 0; quarter < 3; quarter += 1) yield* sweepAfter(15);
    expect(statuses()).toEqual(["running"]);
    yield* attempt.step("look-1", looked());
    yield* attempt.finish(ok({ looks: 1, found: "All is well" }));
    yield* film("three");
    yield* sweepAfter(14);
    expect(statuses()).toEqual(["passed"]);
    yield* sweepAfter(1);
    expect(statuses()).toEqual(["queued", "passed"]);
  }));

  // @spec INV-WF-114
  it.effect("goes on with the conversation of the last launch in which its agent said something", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const first = yield* carryOut();
    yield* film("two");
    yield* sweepAfter(30);
    expect(inputOf(newest())).toMatchObject({ payload: { goesOnFrom: first } });
    // This one is ended before its agent was asked anything.
    yield* kill();
    yield* sweepAfter(30);
    yield* sweepAfter(30);
    expect(launches()).toHaveLength(3);
    expect(inputOf(newest())).toMatchObject({ payload: { goesOnFrom: first } });
  }));

  // @spec INV-WF-114
  it.effect("goes on with it also when its agent keeps no conversation of its own, and so has no name for it", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const attempt = yield* begin();
    yield* attempt.step("look-1", looked());
    yield* attempt.finish(ok({ looks: 1, found: "All is well" }));
    yield* film("two");
    yield* sweepAfter(30);
    expect(inputOf(newest())).toMatchObject({ payload: { goesOnFrom: attempt.runId } });
  }));

  it.effect("looks when runs have waited for long and nothing comes out of them", () => Effect.gen(function* () {
    yield* openFilms();
    yield* t.push("stuck", "films");
    for (let look = 0; look < 3; look += 1) yield* sweepAfter(30);
    expect(launches()).toEqual([]);
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["queued"]);
  }));

  it.effect("comes sooner once `every` is made shorter, and is not started for all the times it missed", () => Effect.gen(function* () {
    yield* loadFilms({ ...SUPERVISOR, every: "2 days" });
    yield* sweep();
    yield* film("one");
    yield* loadFilms({ ...SUPERVISOR, every: "10 minutes" });
    yield* sweepAfter(1);
    expect(launches()).toEqual([]);
    yield* sweepAfter(10);
    expect(statuses()).toEqual(["queued"]);
    yield* sweepAfter(600);
    expect(statuses()).toEqual(["queued"]);
    expect(Date.parse(row()?.next_look_at ?? "")).toBeGreaterThan(Date.now());
  }));

  const DAY = 24 * 60;
  const waiting = () => launches().filter(({ status }) => status === "queued");

  // All that it had been told of was dated a day ahead, so it was not started again before that day.
  // @spec INV-WF-113
  it.effect("goes on as usual once a clock is put right by which it had looked tomorrow", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(DAY);
    yield* carryOut();
    yield* sweep();
    later(-DAY * MINUTE);
    yield* sweep();
    yield* film("two");
    yield* sweepAfter(30);
    const [next, ...others] = waiting();
    expect(others).toEqual([]);
    const attempt = yield* t.take(next?.id ?? "none", "keeper");
    yield* attempt.step("look-1", looked());
    yield* attempt.finish(ok({ looks: 1, found: "All is well" }));

    yield* sweepAfter(30);
    expect(row()?.not_started).toBe("Nothing is new since the last look");
    yield* ask("Look at the captions of Tides");
    yield* sweep();
    expect(waiting().map(({ id }) => inputOf(id))).toMatchObject([{ payload: { goesOnFrom: next?.id } }]);
  }));

  // @spec INV-WF-113
  it.effect("looks at what is made after a clock is put right by which it was first seen tomorrow", () => Effect.gen(function* () {
    later(DAY * MINUTE);
    yield* openFilms();
    later(-DAY * MINUTE);
    yield* sweepAfter(1);
    yield* film("one");
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["queued"]);
  }));

  // @spec INV-WF-113
  it.effect("wakes from its wait when that was begun by a clock that was a day ahead", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(DAY);
    const attempt = yield* begin();
    yield* attempt.ask({ kind: "timer", name: "wait-1", durationMs: 20 * MINUTE });
    yield* attempt.waitFor("wait-1");
    later(-DAY * MINUTE);
    const ring = () => Effect.suspend(() => t.deps.workflow.wakeDueClocks({ now: new Date().toISOString() }));
    yield* ring();
    later(19 * MINUTE);
    yield* ring();
    expect(statuses()).toEqual(["sleeping"]);
    later(MINUTE);
    yield* ring();
    expect(statuses()).toEqual(["queued"]);
  }));
});

describe("supervisors of several factories", () => {
  // @spec INV-DISPATCH-037
  it.effect.each([["as many at once as a queue may take", false], ["as many at once as a queue has shown that it can take", true]] as const)("go on beside one that breaks off time after time, with %s", ([, enabled]) => Effect.gen(function* () {
    yield* reopen({ ...defaultFactorifyConfig, adaptiveQueues: { ...defaultFactorifyConfig.adaptiveQueues, enabled } });
    yield* openFilms();
    yield* film("one");
    for (let launch = 0; launch < 4; launch += 1) {
      yield* sweepAfter(30);
      const attempt = yield* begin();
      yield* attempt.startStep("look-1");
      yield* attempt.finish(failed("provider_rate_limit_claude", "Too many requests"));
    }
    yield* loadBooks();
    yield* sweep();
    later(1000);
    yield* ask();
    yield* noteAsk(t.deps, "books", "", new Date());
    yield* sweep();
    yield* begin();
    const [ofBooks] = listLaunches(t.db.orm, "books", 1);
    yield* t.register("librarian", { workflows: ["factorify-supervisor@1"], capabilities: ["code:books"] });
    expect((yield* t.claim("librarian"))?.id).toBe(ofBooks?.id);
    // People hear of it from the supervisor itself, and not that all of them wait for each other now.
    expect((yield* listAlerts.run(t.deps, {})).alerts.map(({ title }) => title)).toEqual(['The supervisor of "Films" broke off']);
  }));
});

describe("a supervisor that is ended", () => {
  // @spec INV-WF-115
  it.effect("by a person comes back a full `every` later, also with nothing new, and is told of it", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const attempt = yield* begin();
    yield* talk(attempt.runId);
    later(10 * MINUTE);
    yield* kill("You are in my way");
    expect(yield* attempt.finish()).toBe("cancelled");
    yield* sweep();
    yield* sweepAfter(29);
    expect(statuses()).toEqual(["cancelled"]);
    yield* sweepAfter(1);
    expect(statuses()).toEqual(["queued", "cancelled"]);
    expect(inputOf(newest())).toMatchObject({ payload: { goesOnFrom: attempt.runId, cutShort: { by: "person", why: "You are in my way" } } });
    // The factory runs, so there is nothing to tell.
    expect(yield* told()).toEqual([]);
  }));

  // @spec INV-WF-115
  it.effect("by a person stays away for a full `every` also when they had asked it something before they ended it", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const attempt = yield* begin();
    later(MINUTE);
    yield* ask("The captions are too small");
    yield* sweep();
    later(MINUTE);
    yield* kill("Leave it, I do it myself");
    expect(yield* attempt.finish()).toBe("cancelled");
    yield* sweepAfter(29);
    expect(statuses()).toEqual(["cancelled"]);
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["queued", "cancelled"]);

    // What they ask once they have ended it is a new wish, also while its worker has yet to stop.
    const next = yield* begin();
    yield* kill();
    later(1000);
    yield* ask("Look at the outfits instead");
    expect(yield* next.finish()).toBe("cancelled");
    yield* sweep();
    expect(statuses()).toEqual(["queued", "cancelled", "cancelled"]);
  }));

  it.effect("leaves the factory stopped, which people are told of with when it is back", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    yield* begin();
    yield* stopIt();
    yield* kill();
    yield* t.attemptOf(newest(), 1, "keeper").finish();
    yield* sweep();
    yield* sweep();
    expect(yield* told()).toEqual([
      {
        title: '"Films" stays stopped',
        detail: "Its supervisor had stopped it (The captions run into each other), and was ended before it was done. It looks again in 30 minutes, unless it is turned off. Start the factory yourself if you do not want to wait.",
        needsYou: false,
      },
    ]);
  }));

  it.effect("by a failure is started again at its next time and told why, and people hear of it twice a day at most", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    for (let launch = 0; launch < 3; launch += 1) {
      yield* sweepAfter(30);
      const attempt = yield* begin();
      yield* attempt.startStep("look-1");
      yield* attempt.finish(failed("signed_out", "Claude is signed out"));
      yield* sweep();
    }
    expect(statuses()).toEqual(["failed", "failed", "failed"]);
    expect(inputOf(newest())).toMatchObject({ payload: { cutShort: { by: "failure", why: "Claude is signed out" } } });
    expect(yield* told()).toEqual([{ title: 'The supervisor of "Films" broke off', detail: "Claude is signed out. It is started again in 30 minutes, unless it is turned off.", needsYou: true }]);
    yield* sweepAfter(12 * 60);
    yield* (yield* begin()).finish(failed("signed_out", "Claude is signed out"));
    yield* sweep();
    expect(yield* told()).toHaveLength(2);
  }));

  // @spec INV-WF-137
  it.effect("by a failure is told of again when the factory is stopped by then, and once for that stop", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    for (let launch = 0; launch < 3; launch += 1) {
      yield* sweepAfter(30);
      const attempt = yield* begin();
      yield* attempt.startStep("look-1");
      // The first broke off before it did anything.
      if (launch === 1) yield* stopIt();
      yield* attempt.finish(failed("signed_out", "Claude is signed out"));
      yield* sweep();
    }
    expect((yield* told()).map(({ detail }) => detail)).toEqual([
      "Claude is signed out. The factory is stopped meanwhile. It is started again in 30 minutes, unless it is turned off.",
      "Claude is signed out. It is started again in 30 minutes, unless it is turned off.",
    ]);
  }));

  // @spec INV-WF-115
  it.effect("is never resumed or queued by hand", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const launch = yield* carryOut();
    expect(yield* failureCode(t.resume(launch))).toBe("conflict");
    expect(yield* failureCode(t.push("by-hand", "factorify-supervisor"))).not.toBe("succeeded");
    expect(launches()).toHaveLength(1);
  }));
});

describe("a supervisor that a person asks to look", () => {
  it.effect("is started at once with nothing new, and its rhythm stays as it was", () => Effect.gen(function* () {
    yield* openFilms();
    const next = row()?.next_look_at;
    later(5 * MINUTE);
    yield* ask("Look at the captions of Tides");
    yield* sweep();
    expect(statuses()).toEqual(["queued"]);
    expect(row()?.next_look_at).toBe(next);
    yield* carryOut();
    yield* sweep();
    expect(statuses()).toEqual(["passed"]);
  }));

  it.effect("is woken when it sleeps, and looks once more when it was in the middle of its last look", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const attempt = yield* begin();
    yield* attempt.step("look-1", looked("Waiting for the film made again"));
    yield* attempt.ask({ kind: "timer", name: "wait-1", durationMs: 20 * MINUTE });
    yield* attempt.waitFor("wait-1");
    yield* sweepAfter(1);
    expect(statuses()).toEqual(["sleeping"]);
    yield* ask();
    yield* sweep();
    expect(statuses()).toEqual(["queued"]);

    const again = yield* begin();
    const { until } = looked();
    later(MINUTE);
    yield* ask("And the outfits");
    yield* sweep();
    yield* again.step("look-2", { until, found: "It is right now" });
    yield* again.finish(ok({ looks: 2, found: "It is right now" }));
    yield* sweep();
    expect(statuses()).toEqual(["queued", "passed"]);
  }));

  it.effect("comes while it is turned off, and is not started again by itself then", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    const supervisor = row();
    if (supervisor) saveSupervisor(t.db.orm, { ...supervisor, is_on: false });
    yield* sweepAfter(60);
    expect(launches()).toEqual([]);
    yield* ask();
    yield* sweep();
    expect(statuses()).toEqual(["queued"]);
    yield* (yield* begin()).finish(failed("signed_out"));
    yield* sweepAfter(60);
    yield* sweepAfter(60);
    expect(statuses()).toEqual(["failed"]);
  }));
});

describe("a supervisor that has stopped the factory", () => {
  /** A launch that stopped the factory, changed its code, had the film "one" made again, and ended before that was done. */
  const sentBack = () =>
    Effect.gen(function* () {
      yield* openFilms();
      yield* film("one", { error: "captions_cut" });
      yield* sweepAfter(30);
      yield* stopIt();
      noteChange(t.db.orm, "films", "Numbers stay together");
      const { runId, attempt, step, finish } = yield* begin();
      yield* makeRunAgain.run(t.deps, { workerId: "keeper", runId, attempt, run: "one", fromStep: "write", note: "Keep the numbers together" });
      yield* step("look-1", looked("It is made again"));
      yield* finish(ok({ looks: 1, found: "It is made again" }));
    });

  // @spec INV-WF-137
  it.effect("and ended leaves it to a person, who is told once, unless the agent has told them already", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    yield* stopIt();
    yield* carryOut("I could not find the cause");
    yield* sweep();
    const needsYou = { title: '"Films" is stopped and needs you', detail: "Its supervisor stopped it and leaves it stopped: The captions run into each other.", needsYou: true };
    expect(yield* told()).toEqual([needsYou]);
    // With nothing new it is not paid to look at a factory that stands still.
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["passed"]);
    expect(row()?.not_started).toBe("The factory is stopped, and nothing is new");
    yield* sweepAfter(24 * 60);
    expect(yield* told()).toEqual([needsYou]);
  }));

  // The dashboard went on saying that a factory was stopped and needed them after they had started it.
  it.effect("and ended waits for a person until they start it, and not after that", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    yield* stopIt();
    yield* carryOut("I could not find the cause");
    yield* sweep();
    const waiting = () => listAlerts.run(t.deps, {}).pipe(Effect.map(({ alerts }) => alerts.filter(waitsForYou).map(({ title }) => title)));
    expect(yield* waiting()).toEqual(['"Films" is stopped and needs you']);
    yield* startFactoryFor(t.deps, { factoryId: "films", by: "operator" });
    expect(yield* waiting()).toEqual([]);
    expect((yield* told()).map(({ title }) => title)).toEqual(['"Films" is stopped and needs you']);
  }));

  it.effect.each([
    ["not once more when the agent asked them for something itself", true, "Which font is it to be?"],
    ["also when the agent only told them how it goes", false, '"Films" is stopped and needs you'],
  ] as const)("and ended is told of, %s", ([, needsThem, asksThem]) => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const { runId, attempt, step, finish } = yield* begin();
    yield* stopIt();
    yield* tellPerson.run(t.deps, { workerId: "keeper", runId, attempt, title: "Which font is it to be?", detail: "I tried two", needsThem });
    yield* step("look-1", looked());
    yield* finish(ok({ looks: 1, found: "It is the font" }));
    yield* sweep();
    expect((yield* told()).filter(({ needsYou }) => needsYou).map(({ title }) => title)).toEqual([asksThem]);
  }));

  // @spec INV-WF-137
  it.effect("and ended while the run that it sent back is still being made says so, and asks for a person only once that one did not help", () => Effect.gen(function* () {
    yield* sentBack();
    yield* sweep();
    const waits = {
      title: '"Films" stays stopped',
      detail: 'Its supervisor had stopped it (The captions run into each other), and run "one" is still being made again to show whether that is put right. It looks again in 30 minutes, unless it is turned off. Start the factory yourself if you do not want to wait.',
      needsYou: false,
    };
    expect(yield* told()).toEqual([waits]);

    later(MINUTE);
    yield* (yield* t.take("one")).finish(failed("captions_cut"));
    yield* sweepAfter(30);
    yield* carryOut("It is no better");
    yield* sweep();
    expect(yield* told()).toEqual([{ title: '"Films" is stopped and needs you', detail: "Its supervisor stopped it and leaves it stopped: The captions run into each other.", needsYou: true }, waits]);
  }));

  // It went on saying that it looks again in 30 minutes, and nobody was told that the factory now waited for them.
  // @spec INV-WF-137
  it.effect("and is turned off leaves the factory to a person, who is told so once", () => Effect.gen(function* () {
    yield* sentBack();
    yield* sweep();
    const turn = (on: boolean) => turnSupervisor.run(t.deps, { factoryId: "films", on });
    const toStart = () => listAlerts.run(t.deps, {}).pipe(Effect.map(({ alerts }) => alerts.filter(waitsForYou).map(({ detail }) => detail)));
    expect(yield* toStart()).toEqual([]);
    later(MINUTE);
    for (const on of [false, false, true, false]) yield* turn(on);
    expect(yield* toStart()).toEqual(["Its supervisor had stopped it (The captions run into each other), and was turned off. Nobody looks after it now, so start the factory yourself once that is put right."]);
    yield* startFactoryFor(t.deps, { factoryId: "films", by: "operator" });
    expect(yield* toStart()).toEqual([]);
    // One that runs, or that a person stopped, needs nobody told.
    for (const on of [true, false]) yield* turn(on);
    yield* stopFactoryFor(t.deps, { factoryId: "films", by: "operator", reason: "Mine" });
    for (const on of [true, false]) yield* turn(on);
    expect(yield* toStart()).toEqual([]);
  }));

  // @spec INV-WF-135
  it.effect("tells people once why no worker takes up the run that it sent back, but not while it is only its turn that has to come", () => Effect.gen(function* () {
    yield* sentBack();
    const waits = () => Effect.map(told(), (all) => all.filter(({ title }) => title.includes("for want of a worker")));
    yield* sweepAfter(20);
    expect(yield* waits()).toEqual([]);
    t.db.raw.exec(`UPDATE workers SET workflows_json = '[]' WHERE worker_id = 'w1'`);
    yield* sweep();
    yield* sweepAfter(5);
    const [notice, ...more] = yield* waits();
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ title: '"Films" stays stopped for want of a worker', needsYou: true });
    expect(notice?.detail).toContain('Its supervisor had run "one" made again to see whether all is well, and no worker has taken that up for 20 minutes. No online worker has article@1.');
    // What a person stopped is theirs, and they know why nothing is made.
    later(24 * 60 * MINUTE);
    yield* stopFactoryFor(t.deps, { factoryId: "films", by: "operator", reason: "Mine" });
    yield* sweep();
    expect(yield* waits()).toHaveLength(1);
  }));

  const cannotGoOn = () => Effect.map(told(), (all) => all.filter(({ title }) => title.includes("cannot go on")));

  // Only its page said so, for up to a day.
  // @spec INV-WF-145
  it.effect("and whose agent has no room tells people once why the factory stays stopped, and how it ended as well", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    yield* stopIt();
    for (let ask = 0; ask < 4; ask += 1) {
      const attempt = yield* begin();
      yield* attempt.startStep("look-1");
      yield* attempt.retry("look-1", { signature: "provider_rate_limit_claude", message: "The usage limit is reached" });
      yield* sweep();
      expect(yield* cannotGoOn()).toHaveLength(ask < 2 ? 0 : 1);
      yield* sweepAfter(9);
    }
    expect(yield* cannotGoOn()).toEqual([
      {
        title: '"Films" stays stopped, because its supervisor cannot go on',
        detail:
          "Its supervisor had stopped it (The captions run into each other), and has not been able to go on for 18 minutes. It waits for claude to have room again. It has had none for 18 minutes. The run asks again in 2 minutes. For a day, that uses up none of its tries. The last answer: The usage limit is reached (provider_rate_limit_claude). Start the factory yourself if you do not want to wait.",
        needsYou: true,
      },
    ]);
    yield* carryOut("I could not find the cause");
    yield* sweep();
    expect((yield* told()).map(({ title }) => title)).toContain('"Films" is stopped and needs you');
  }));

  // @spec INV-WF-145
  it.effect("and for which no worker is free says so, but not while the factory runs", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const waitWithoutRoom = (minutes: number) =>
      Effect.gen(function* () {
        later(minutes * MINUTE);
        yield* addKeeper();
        t.db.raw.exec("UPDATE workers SET max_concurrency = 0 WHERE worker_id = 'keeper'");
        yield* sweep();
      });
    yield* waitWithoutRoom(20);
    expect(yield* told()).toEqual([]);
    yield* stopIt();
    for (let minute = 0; minute < 3; minute += 1) yield* waitWithoutRoom(1);
    expect((yield* cannotGoOn()).map(({ detail }) => detail)).toEqual([
      "Its supervisor had stopped it (The captions run into each other), and has not been able to go on for 21 minutes. keeper (host) holds as many runs as it takes: 0 of 0. Start the factory yourself if you do not want to wait.",
    ]);
  }));

  // Nobody else would ever see it: people were told that the supervisor comes back.
  // @spec INV-WF-137
  it.effect("looks once more when the run that it sent back does not come out for long", () => Effect.gen(function* () {
    yield* sentBack();
    for (let look = 0; look < 3; look += 1) yield* sweepAfter(30);
    expect(statuses()).toEqual(["passed"]);
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["queued", "passed"]);
  }));

  // @spec INV-WF-137
  it.effect("looks once more when that run is at work for long, also while many others are", () => Effect.gen(function* () {
    yield* openFilms();
    for (let other = 0; other < 20; other += 1) {
      yield* t.push(`other-${other}`, "films");
      const { ask: askFor, waitFor } = yield* t.take(`other-${other}`);
      yield* askFor({ kind: "timer", name: "rest", durationMs: 9000 * MINUTE });
      yield* waitFor("rest");
    }
    yield* sentBack();
    const attempt = yield* t.take("one");
    yield* attempt.ask({ kind: "timer", name: "rest", durationMs: 9000 * MINUTE });
    yield* attempt.waitFor("rest");
    for (let look = 0; look < 3; look += 1) yield* sweepAfter(30);
    expect(statuses()).toEqual(["passed"]);
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["queued", "passed"]);
  }));

  it.effect("is started again to see what came of the run that it had made again", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    yield* stopIt();
    noteChange(t.db.orm, "films", "Numbers stay together");
    yield* carryOut();
    yield* startFactoryFor(t.deps, { factoryId: "films", by: "operator" });
    yield* film("two");
    yield* sweepAfter(30);
    expect(statuses()).toEqual(["queued", "passed"]);
  }));
});

describe("a supervisor that nobody can carry out", () => {
  // @spec INV-WF-137
  it.effect("waits, which people are told of once, however long it goes on", () => Effect.gen(function* () {
    yield* loadFilms();
    yield* sweep();
    yield* film("one");
    later(30 * MINUTE);
    yield* sweep();
    expect(statuses()).toEqual(["queued"]);
    later(10 * MINUTE);
    yield* sweep();
    expect(yield* told()).toEqual([]);
    later(5 * MINUTE);
    yield* sweep();
    later(5 * MINUTE);
    yield* sweep();
    // Nobody may ever have this code again, as when the vertical is gone.
    for (let day = 0; day < 3; day += 1) {
      later(24 * 60 * MINUTE);
      yield* sweep();
    }
    expect(yield* told()).toEqual([
      {
        title: 'Nobody looks after "Films"',
        detail: 'Its supervisor has waited for 15 minutes, because no online worker has the code of "films". If one is running, its log says why that code did not load. Otherwise start one: pnpm factorify worker start',
        needsYou: true,
      },
    ]);
  }));

  it.effect("is ended when the code of its factory names no supervisor any more", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    yield* withoutSupervisor();
    yield* sweep();
    yield* sweep();
    expect(statuses()).toEqual(["cancelled"]);
    expect(row()?.launch_id).toBeNull();
    yield* film("two");
    yield* sweepAfter(60);
    expect(launches()).toHaveLength(1);
    expect(yield* told()).toEqual([]);
  }));
});
