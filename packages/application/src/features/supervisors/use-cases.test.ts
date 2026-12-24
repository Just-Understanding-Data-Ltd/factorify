import { findSupervisor, openStop } from "@domains/factories";
import { recordExternalRef } from "@domains/factory-runs";
import { describe, expect, it } from "@effect/vitest";
import type { SupervisorSettings } from "@factorify/sdk/factory-settings";
import { Effect } from "effect";
import { failureCode } from "../../platform/testing";
import { later, t, useWorkflowTest } from "../../workflows/run-workflow/testing";
import { addKeeper, begin, carryOut, film, inputOf, launches, loadFilms, looked, MINUTE, newest, openFilms, SUPERVISOR, sweep, sweepAfter, withoutSupervisor } from "../../workflows/supervision/testing";
import { startFactory, stopFactory } from "../factories/use-cases";
import { claimRun, deregisterWorker, registerWorker } from "../workers/use-cases";
import { listAlerts } from "../studio/use-cases";
import { endLaunch, getSupervisor, lookNow, makeRunAgain, readNews, readRun, recordChange, startSupervised, stopSupervised, tellPerson, turnSupervisor } from "./use-cases";

useWorkflowTest();

const films = { factoryId: "films" };
const standing = () => getSupervisor.run(t.deps, films);
const titles = () => listAlerts.run(t.deps, films).pipe(Effect.map(({ alerts }) => alerts.map(({ title, needs_you }) => [title, needs_you === 1])));
const refusal = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) => Effect.map(Effect.flip(effect), ({ message }) => message);

const removeWorkers = (...ids: ReadonlyArray<string>) => Effect.forEach(ids, (workerId) => deregisterWorker.run(t.deps, { workerId }));

/** A launch that is at its first look, and what its worker may ask with. */
const working = (supervisor: SupervisorSettings = SUPERVISOR) =>
  Effect.gen(function* () {
    yield* openFilms(supervisor);
    yield* film("one", { score: 40 });
    yield* sweepAfter(30);
    const attempt = yield* begin();
    yield* attempt.startStep("look-1");
    return { attempt, claimed: { workerId: "keeper", runId: attempt.runId, attempt: attempt.attempt } };
  });

describe("what a person does about a supervisor", () => {
  it.effect("they see its settings, when it looks next, and what it found", () => Effect.gen(function* () {
    expect(yield* failureCode(getSupervisor.run(t.deps, { factoryId: "nobody" }))).toBe("not_found");
    expect(yield* getSupervisor.run(t.deps, { factoryId: "fac" })).toMatchObject({ settings: null, nextLookAt: null, launches: [] });
    yield* openFilms();
    expect(yield* standing()).toMatchObject({ settings: SUPERVISOR, isOn: true, nextLookAt: "2026-06-01T12:30:00.000Z", doing: null, launches: [] });
    yield* film("one");
    yield* sweepAfter(30);
    expect((yield* standing()).doing).toContain("Nothing is in its way");
    const runId = yield* carryOut("The captions are right");
    yield* sweep();
    expect(yield* standing()).toMatchObject({
      doing: null,
      isEnding: false,
      launches: [{ runId, status: "passed", endedAt: new Date().toISOString(), looks: [{ found: "The captions are right" }] }],
    });
  }));

  it.effect("they see when it goes on while it waits between two looks", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    const attempt = yield* begin();
    yield* attempt.step("look-1", looked("Waiting for the film made again"));
    yield* attempt.ask({ kind: "timer", name: "wait-1", durationMs: 20 * MINUTE });
    const goesOnAt = new Date(Date.now() + 20 * MINUTE).toISOString();
    yield* attempt.waitFor("wait-1");
    yield* sweepAfter(1);
    expect(yield* standing()).toMatchObject({ nextLookAt: goesOnAt, launches: [{ status: "sleeping" }] });
  }));

  // @spec INV-WF-115
  it.effect("they end it whatever it is doing, and from then on it can do nothing more", () => Effect.gen(function* () {
    const { attempt, claimed } = yield* working();
    yield* stopSupervised.run(t.deps, { ...claimed, reason: "The captions run into each other" });
    expect(yield* endLaunch.run(t.deps, { ...films, reason: "Not now" })).toMatchObject({ isEnding: true });
    // Its worker does not know yet.
    const ended = "The person has ended this launch. Do nothing more";
    expect(yield* refusal(startSupervised.run(t.deps, claimed))).toBe(ended);
    expect(yield* refusal(recordChange.run(t.deps, { ...claimed, changeId: "a", changed: "Numbers stay together" }))).toBe(ended);
    expect(yield* refusal(makeRunAgain.run(t.deps, { ...claimed, run: "one", fromStep: "write", note: "Again" }))).toBe(ended);
    expect(yield* refusal(tellPerson.run(t.deps, { ...claimed, title: "Wait", detail: "I am not done", needsThem: true }))).toBe(ended);
    expect(yield* refusal(readNews.run(t.deps, claimed))).toBe(ended);
    expect(yield* attempt.finish()).toBe("cancelled");
    yield* sweep();
    expect(yield* standing()).toMatchObject({ isEnding: false, nextLookAt: new Date(Date.now() + 30 * MINUTE).toISOString(), stopped: { by: "supervisor" } });
    expect(yield* failureCode(endLaunch.run(t.deps, films))).toBe("conflict");
  }));

  it.effect("they end one that waits for a worker or between two looks at once", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    expect(yield* endLaunch.run(t.deps, films)).toMatchObject({ doing: null, isEnding: false, launches: [{ status: "cancelled" }] });
    expect(findSupervisor(t.db.orm, "films")?.launch_id).toBeNull();
  }));

  it.effect("they have it look now and tell it something, which it is given as their word", () => Effect.gen(function* () {
    yield* openFilms();
    expect(yield* lookNow.run(t.deps, { ...films, message: "  Look at Tides  " })).toMatchObject({ launches: [{ status: "queued" }] });
    const attempt = yield* begin();
    expect(yield* readNews.run(t.deps, { workerId: "keeper", runId: attempt.runId, attempt: 1 })).toMatchObject({ asked: [{ message: "Look at Tides" }], made: [] });
    expect(yield* refusal(lookNow.run(t.deps, { factoryId: "fac" }))).toBe('Nobody looks after "fac". Add `supervisor: { agent, every, prompt }` to its definition and load it again');
  }));

  it.effect("they turn it off, which ends what it does and keeps it away, and on again", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one");
    yield* sweepAfter(30);
    later(1000);
    yield* lookNow.run(t.deps, { ...films, message: "Look at Tides" });
    later(1000);
    expect(yield* turnSupervisor.run(t.deps, { ...films, on: false })).toMatchObject({ isOn: false, nextLookAt: null, launches: [{ status: "cancelled" }] });
    yield* film("two");
    yield* sweepAfter(120);
    yield* loadFilms();
    yield* sweepAfter(120);
    expect(launches()).toHaveLength(1);
    expect(yield* turnSupervisor.run(t.deps, { ...films, on: true })).toMatchObject({ isOn: true, launches: [{ status: "queued" }, { status: "cancelled" }] });
    expect(inputOf(newest())).toMatchObject({ payload: { cutShort: { by: "person", why: "The supervisor was turned off" } } });
  }));

  it.effect("one that was never seen can be turned off before it is started once", () => Effect.gen(function* () {
    yield* loadFilms();
    expect(yield* turnSupervisor.run(t.deps, { ...films, on: false })).toMatchObject({ isOn: false });
    yield* film("one");
    yield* sweepAfter(60);
    expect(launches()).toEqual([]);
    yield* withoutSupervisor();
    expect(yield* failureCode(turnSupervisor.run(t.deps, { ...films, on: true }))).toBe("bad_request");
  }));
});

describe("what a supervisor does through its worker", () => {
  // @spec INV-WF-117
  it.effect("needs the launch it is asked for, and stays with its factory", () => Effect.gen(function* () {
    const { claimed } = yield* working();
    yield* t.push("theirs");
    yield* t.push("elsewhere", "fac");
    expect(yield* failureCode(readNews.run(t.deps, { ...claimed, workerId: "w1" }))).toBe("conflict");
    expect(yield* failureCode(readNews.run(t.deps, { ...claimed, attempt: 2 }))).toBe("conflict");
    expect(yield* failureCode(readNews.run(t.deps, { ...claimed, runId: "one" }))).toBe("not_found");
    expect(yield* refusal(readRun.run(t.deps, { ...claimed, run: "elsewhere" }))).toBe('The factory has no run "elsewhere"');
    expect(yield* refusal(makeRunAgain.run(t.deps, { ...claimed, run: "elsewhere", fromStep: "write", note: "Again" }))).toBe('The factory has no run "elsewhere"');
    const seen = yield* readRun.run(t.deps, { ...claimed, run: "one" });
    expect(seen.files[0]?.uri).toContain("/one/attempt-1/article.md");
    expect(seen).toMatchObject({ run: { id: "one", score: 40 }, steps: [{ name: "write", value: "A film" }, { name: "check", score: 40 }], files: [{ name: "article.md", isMain: false }], said: [] });
  }));

  // @spec INV-WF-117
  it.effect("is refused when its settings do not let it", () => Effect.gen(function* () {
    const { claimed } = yield* working({ ...SUPERVISOR, may: "tell" });
    expect(yield* refusal(stopSupervised.run(t.deps, { ...claimed, reason: "Bad" }))).toBe('The supervisor of "films" may not stop the factory or start it: its settings say may: "tell"');
    expect(yield* failureCode(recordChange.run(t.deps, { ...claimed, changeId: "a", changed: "x" }))).toBe("bad_request");
    expect(openStop(t.db.orm, "films")).toBeUndefined();
    yield* tellPerson.run(t.deps, { ...claimed, title: "The captions are wrong", detail: "In one", needsThem: true });
    yield* tellPerson.run(t.deps, { ...claimed, title: "The captions are wrong", detail: "In one", needsThem: true });
    expect(yield* titles()).toEqual([["The captions are wrong", true]]);
  }));

  it.effect("it stops the factory, changes it, has a film made again and starts it once that is right", () => Effect.gen(function* () {
    const { attempt, claimed } = yield* working();
    yield* t.push("two", "films");
    expect(yield* stopSupervised.run(t.deps, { ...claimed, reason: "The captions run into each other" })).toEqual({ ok: true, byPerson: false });
    yield* stopSupervised.run(t.deps, { ...claimed, reason: "The captions run into each other" });
    const change = { changeId: "c1", changed: "Numbers stay together.", commit: "abc123def456789012345678901234567890abcd" };
    // It says who else takes runs of the factory, whether or not a supervisor is carried out beside them, and no other worker.
    yield* addKeeper("studio-supervisor");
    yield* t.register("books", { workflows: ["book@1"] });
    expect(yield* recordChange.run(t.deps, { ...claimed, ...change })).toEqual({ ok: true, left: 2, elsewhere: ["w1"] });
    yield* t.register("laptop");
    t.db.raw.prepare(`UPDATE workers SET status = 'offline' WHERE worker_id = 'laptop'`).run();
    expect(yield* recordChange.run(t.deps, { ...claimed, ...change })).toEqual({ ok: true, left: 2, elsewhere: ["laptop", "w1"] });
    expect(yield* failureCode(startSupervised.run(t.deps, claimed))).toBe("conflict");
    yield* makeRunAgain.run(t.deps, { ...claimed, run: "one", fromStep: "write", note: "Keep the numbers together" });
    expect(yield* refusal(makeRunAgain.run(t.deps, { ...claimed, run: "one", fromStep: "write", note: "Again" }))).toBe('Run "one" is being made again already (queued). See what comes of it first');
    yield* attempt.step("look-1", looked());
    later(1000);

    // Only that one is given out while the factory is stopped.
    const again = yield* t.take("one");
    expect(yield* t.claim()).toBeNull();
    yield* again.step("write", "A better film");
    yield* again.judge("check", 95);
    expect(yield* again.finish()).toBe("passed");
    later(1000);
    expect(yield* readNews.run(t.deps, claimed)).toMatchObject({ made: [{ run: "one", score: 95 }], stopped: { by: "you", changed: "Numbers stay together (commit abc123def456)", madeAgain: { run: "one", status: "passed" } } });
    yield* startSupervised.run(t.deps, claimed);
    yield* startSupervised.run(t.deps, claimed);
    expect((yield* t.claim())?.id).toBe("two");
    expect(yield* titles()).toEqual(expect.arrayContaining([['"Films" was stopped by its supervisor', false], ['"Films" runs again', false]]));
    expect(yield* titles()).toHaveLength(2);
  }));

  it.effect("leaves alone what is under way, also while it waits for something", () => Effect.gen(function* () {
    const { claimed } = yield* working();
    yield* t.push("two", "films");
    const two = yield* t.take("two");
    yield* two.step("write", "A film");
    const again = () => refusal(makeRunAgain.run(t.deps, { ...claimed, run: "two", fromStep: "write", note: "Again" }));
    yield* two.ask({ kind: "timer", name: "rest", durationMs: 5 * MINUTE });
    yield* two.waitFor("rest");
    expect(yield* again()).toBe('Run "two" is under way (sleeping), so leave it be. Choose one that has ended or waits for a person');
  }));

  // @spec INV-DISPATCH-098
  it.effect("can have a film made again once more when it changes the code before that one is done", () => Effect.gen(function* () {
    const { claimed } = yield* working();
    yield* stopSupervised.run(t.deps, { ...claimed, reason: "The captions run into each other" });
    const change = (changeId: string) => recordChange.run(t.deps, { ...claimed, changeId, changed: `Change ${changeId}` });
    const again = makeRunAgain.run(t.deps, { ...claimed, run: "one", fromStep: "write", note: "Keep the numbers together" });
    yield* change("a");
    yield* again;
    // It was not taken up yet, and shows nothing of this one.
    yield* change("b");
    expect(yield* t.claim()).toBeNull();
    yield* again;
    expect(yield* (yield* t.take("one")).finish()).toBe("passed");
    yield* startSupervised.run(t.deps, claimed);
  }));

  // @spec INV-WF-134
  it.effect("has the film made again only by a worker that has the change, and hears why while there is none", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one", { score: 40 });
    const worker = (workerId: string, instanceId: string) => registerWorker.run(t.deps, { workerId, instanceId, hostSlug: "host", name: workerId, capabilities: [], workflows: ["article@1"] });
    const claims = (workerId: string, instanceId: string) => Effect.map(claimRun.run(t.deps, { workerId, instanceId }), ({ job }) => job?.id);
    yield* worker("desk", "desk-1");
    yield* worker("laptop", "laptop-1");
    yield* addKeeper("desk-supervisor");
    yield* sweepAfter(30);
    const { runId, attempt } = yield* t.take(newest(), "desk-supervisor");
    const claimed = { workerId: "desk-supervisor", runId, attempt };
    yield* stopSupervised.run(t.deps, { ...claimed, reason: "The captions run into each other" });
    yield* recordChange.run(t.deps, { ...claimed, changeId: "a", changed: "Numbers stay together" });
    yield* makeRunAgain.run(t.deps, { ...claimed, run: "one", fromStep: "write", note: "Keep the numbers together" });

    yield* removeWorkers("w1", "desk");
    expect(yield* claims("laptop", "laptop-1")).toBeUndefined();
    const { stopped } = yield* readNews.run(t.deps, claimed);
    expect(stopped?.madeAgain).toEqual({
      run: "one",
      status: "queued",
      waitsBecause: "It is to show that the last change of its code holds, so it goes only to a worker with that change. The code from before is still on: laptop (host).",
    });
    // The one that it was changed on, also after a restart, or any that was started since.
    yield* worker("desk", "desk-2");
    expect((yield* readNews.run(t.deps, claimed)).stopped?.madeAgain?.waitsBecause).toBe("Nothing is in its way: the next worker that asks for work takes it.");
    yield* removeWorkers("desk");
    yield* worker("laptop", "laptop-2");
    expect(yield* claims("laptop", "laptop-2")).toBe("one");
  }));

  // @spec INV-WF-134
  it.effect("has it made again only by a worker that has the change also when it never stopped the factory, or stopped it afterwards", () => Effect.gen(function* () {
    yield* openFilms();
    yield* film("one", { score: 40 });
    const worker = (workerId: string) => registerWorker.run(t.deps, { workerId, instanceId: `${workerId}-1`, hostSlug: "host", name: workerId, capabilities: [], workflows: ["article@1"] });
    const claims = (workerId: string) => Effect.map(claimRun.run(t.deps, { workerId, instanceId: `${workerId}-1` }), ({ job }) => job?.id);
    yield* worker("desk");
    yield* worker("laptop");
    yield* addKeeper("desk-supervisor");
    yield* sweepAfter(30);
    const { runId, attempt } = yield* t.take(newest(), "desk-supervisor");
    const claimed = { workerId: "desk-supervisor", runId, attempt };
    yield* t.push("two", "films");
    yield* recordChange.run(t.deps, { ...claimed, changeId: "a", changed: "Numbers stay together" });
    yield* makeRunAgain.run(t.deps, { ...claimed, run: "one", fromStep: "write", note: "Keep the numbers together" });
    // Everything else is still for anybody.
    expect([yield* claims("laptop"), yield* claims("laptop")]).toEqual(["two", undefined]);
    yield* stopSupervised.run(t.deps, { ...claimed, reason: "The captions still run into each other" });
    expect([yield* claims("laptop"), yield* claims("desk")]).toEqual([undefined, "one"]);
  }));

  // @spec INV-DISPATCH-097
  it.effect("starts the factory only once its change is shown to hold also when it stopped it after the change", () => Effect.gen(function* () {
    const { claimed } = yield* working();
    const start = () => startSupervised.run(t.deps, claimed);
    yield* recordChange.run(t.deps, { ...claimed, changeId: "a", changed: "Numbers stay together", commit: "0123456789abcdef" });
    yield* stopSupervised.run(t.deps, { ...claimed, reason: "Nothing gets better" });
    expect(yield* refusal(start())).toContain("nothing shows yet that the change holds");
    yield* makeRunAgain.run(t.deps, { ...claimed, run: "one", fromStep: "write", note: "Again" });
    expect(yield* refusal(start())).toContain("is still being made again");
  }));

  // @spec INV-WF-118
  it.effect("has so many tries for one problem, and all of them again when a person asks for a look", () => Effect.gen(function* () {
    const { claimed } = yield* working({ ...SUPERVISOR, tries: 2 });
    const change = (changeId: string) => recordChange.run(t.deps, { ...claimed, changeId, changed: `Change ${changeId}` });
    expect(yield* change("a")).toMatchObject({ left: 1 });
    expect(yield* change("b")).toMatchObject({ left: 0 });
    expect(yield* refusal(change("c"))).toBe("You have loaded 2 changes for this problem, which is as many as you may. Leave the factory stopped, and tell the person what you tried");
    later(1000);
    yield* lookNow.run(t.deps, films);
    expect(yield* change("c")).toMatchObject({ left: 1 });
    // The factory ran all the while, so each was told of.
    expect(yield* titles()).toHaveLength(3);
  }));

  // @spec INV-WF-118
  it.effect("has no more tries for a launch, nor for a wish of a person, that a clock dated a day ahead", () => Effect.gen(function* () {
    const DAY = 24 * 3600_000;
    later(DAY);
    const { claimed } = yield* working({ ...SUPERVISOR, tries: 2 });
    const change = (changeId: string) => recordChange.run(t.deps, { ...claimed, changeId, changed: `Change ${changeId}` });
    expect(yield* change("a")).toMatchObject({ left: 1 });
    later(-DAY);
    expect(yield* change("b")).toMatchObject({ left: 0 });
    expect(yield* refusal(change("c"))).toContain("You have loaded 2 changes for this problem");
    later(DAY);
    yield* lookNow.run(t.deps, films);
    later(-DAY);
    expect(yield* change("c")).toMatchObject({ left: 1 });
    expect(yield* change("d")).toMatchObject({ left: 0 });
    expect(yield* refusal(change("e"))).toContain("You have loaded 2 changes for this problem");
  }));

  it.effect("leaves alone what a person stopped, found good or what is published", () => Effect.gen(function* () {
    const { claimed } = yield* working();
    const again = () => refusal(makeRunAgain.run(t.deps, { ...claimed, run: "one", fromStep: "write", note: "Again" }));
    yield* stopFactory.run(t.deps, { ...films, reason: "Mine" });
    expect(yield* stopSupervised.run(t.deps, { ...claimed, reason: "Bad" })).toEqual({ ok: true, byPerson: true });
    expect(yield* again()).toBe("A person stopped the factory, so nothing of it is made again until they start it");
    expect(yield* refusal(startSupervised.run(t.deps, claimed))).toBe('A person stopped the factory "films", so only a person starts it again');
    yield* startFactory.run(t.deps, films);
    t.db.raw.prepare(`UPDATE factory_runs SET human_verdict = 'good' WHERE id = 'one'`).run();
    expect(yield* again()).toBe('A person said that run "one" is good, so it stays as it is');
    t.db.raw.prepare(`UPDATE factory_runs SET human_verdict = NULL WHERE id = 'one'`).run();
    recordExternalRef(t.db.orm, { system: "tube", kind: "film", externalId: "x1", publishedAt: new Date().toISOString() }, { runId: "one", factoryId: "films", at: new Date().toISOString() });
    expect(yield* again()).toBe('What run "one" made is published, so making it again would publish it twice. Choose another run that shows the same problem');
  }));
});
