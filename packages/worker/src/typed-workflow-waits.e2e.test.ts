/** What a run waits for, end to end: people, the factory's rule, time, signals and other runs. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { command, humanReview, judge, runChild, sleep, step, waitForSignal, workflow } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "@factorify/testing/testing";
import { linesOf, node, openLab, pluginOf } from "./testing";

const Nothing = Schema.Struct({});
const queues = { agent: 1 };

/** The same verticals, deployed again with another pass mark than the 80 of `pluginOf`. */
const withPassMark = (verticals: string, passMark: number): string => {
  const next = tempDir();
  mkdirSync(join(next, "lab"));
  writeFileSync(join(next, "lab", "index.mjs"), readFileSync(join(verticals, "lab", "index.mjs"), "utf8").replace('"passThreshold":80', `"passThreshold":${passMark}`));
  return next;
};

describe("a run that waits", () => {
  // @spec INV-DUR-006
  it("keeps its pass mark when another is deployed: it takes the same path again and ends as it was judged", async () => {
    const made: Array<string> = [];
    const paid = (name: string) => step(name, Effect.sync(() => (made.push(name), name)));
    const post = workflow("post", { version: 1, input: Nothing }, (_, run) =>
      Effect.gen(function* () {
        const { score } = yield* judge("check", { handler: Effect.succeed({ score: 85 }) });
        yield* paid(score >= run.passMark ? "publish" : "write-again");
        yield* waitForSignal("seen", Schema.Json);
        return "done";
      }),
    );
    const dir = tempDir();
    const verticals = pluginOf({ id: "posts", workflow: post });
    const before = await openLab(verticals, { dir });
    await before.push("posts", "run_judged");
    await before.work("one", { workflows: [post], queues });
    await before.until("run_judged", "sleeping");
    await before.close();

    const after = await openLab(withPassMark(verticals, 90), { dir });
    await after.push("posts", "run_later");
    await after.work("two", { workflows: [post], queues });
    await after.signal("run_judged", "seen", {});
    await after.until("run_judged", "passed");
    await after.until("run_later", "sleeping");
    expect(made).toEqual(["publish", "write-again"]);
  }, 60_000);

  // @spec INV-WF-015
  it("ends when a person rejects the work, and never goes on", async () => {
    const pitch = workflow("pitch", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        yield* step("write", Effect.succeed("a pitch"));
        yield* humanReview("approve");
        return yield* step("send", Effect.succeed("sent"));
      }),
    );
    const lab = await openLab(pluginOf({ id: "pitches", workflow: pitch }));
    await lab.push("pitches", "run_reject");
    await lab.work("one", { workflows: [pitch], queues });
    await lab.until("run_reject", "waiting-human-review");
    // It waits without a worker.
    expect((await lab.view("run_reject")).leased_by_worker).toBeNull();
    await lab.review("run_reject", { decision: "rejected", note: "Not for us" });
    await lab.until("run_reject", "rejected");
    // Another run goes all the way, so the worker had its chance to take the rejected one up again.
    await lab.push("pitches", "run_next");
    await lab.until("run_next", "waiting-human-review");
    expect(await lab.view("run_reject")).toMatchObject({ status: "rejected", attempts: 1 });
    expect((await lab.entries("run_reject")).map(({ name }) => name)).toEqual(["write", "approve"]);
  }, 60_000);

  // @spec INV-WF-015
  it("is approved by the factory's rule when the verdict is good enough, and asks a person when it is not", async () => {
    const Scored = Schema.Struct({ score: Schema.Number });
    const memo = workflow("memo", { version: 1, input: Scored }, ({ score }) =>
      Effect.gen(function* () {
        yield* judge("check", { handler: command(node("console.log(JSON.stringify({score:Number(process.argv[1])}))", String(score))) });
        const review = yield* humanReview("approve");
        return yield* step("file", Effect.succeed(`${review.by}, ${review.automatic}`));
      }),
    );
    const lab = await openLab(pluginOf({ id: "memos", workflow: memo, approvalMode: "auto_approve", autoApproveMinScore: 90 }));
    await lab.push("memos", "run_good", { score: 95 });
    // Good enough to pass, but not to go unread.
    await lab.push("memos", "run_fair", { score: 85 });
    await lab.work("one", { workflows: [memo], queues });
    await lab.until("run_good", "passed");
    expect((await lab.entry("run_good", "file")).outcome).toEqual({ ok: true, value: "system:auto_approve, true" });
    await lab.until("run_fair", "waiting-human-review");
    await lab.review("run_fair", { decision: "approved" });
    await lab.until("run_fair", "passed");
    expect((await lab.entry("run_fair", "file")).outcome).toEqual({ ok: true, value: "sam, false" });
  }, 60_000);

  // @spec INV-WF-037
  it("is approved without a score, unless the factory names a score to reach", async () => {
    const memo = workflow("memo", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        yield* step("write", Effect.succeed("a memo"));
        return (yield* humanReview("approve")).by;
      }),
    );
    const open = await openLab(pluginOf({ id: "memos", workflow: memo, approvalMode: "auto_approve" }));
    await open.push("memos", "run_open");
    await open.work("one", { workflows: [memo], queues });
    await open.until("run_open", "passed");
    const strict = await openLab(pluginOf({ id: "memos", workflow: memo, approvalMode: "auto_approve", autoApproveMinScore: 90 }));
    await strict.push("memos", "run_strict");
    await strict.work("one", { workflows: [memo], queues });
    await strict.until("run_strict", "waiting-human-review");
  }, 60_000);

  // @spec INV-WF-016
  it("sleeps without a worker, for no less than it was asked to", async () => {
    const nap = workflow("nap", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        yield* step("before", Effect.succeed("early"));
        yield* sleep("rest", "2 seconds");
        return yield* step("after", Effect.succeed("late"));
      }),
    );
    const lab = await openLab(pluginOf({ id: "naps", workflow: nap }));
    await lab.push("naps", "run_nap");
    await lab.work("one", { workflows: [nap], queues });
    await vi.waitFor(async () => expect(await lab.journal("run_nap")).toEqual(["before: completed", "rest: waiting"]), { timeout: 20_000 });
    await vi.waitFor(async () => expect((await lab.view("run_nap")).leased_by_worker).toBeNull());
    await lab.until("run_nap", "passed");
    const rest = await lab.entry("run_nap", "rest");
    const after = await lab.entry("run_nap", "after");
    expect(Date.parse(after.startedAt) - Date.parse(rest.startedAt)).toBeGreaterThanOrEqual(2_000);
  }, 60_000);

  // @spec INV-WF-017
  it("is given a signal sent before it asked, and one sent while it waits", async () => {
    const Order = Schema.Struct({ cups: Schema.Number });
    const cafe = workflow("cafe", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        const first = yield* waitForSignal("order", Order);
        const second = yield* waitForSignal("refill", Order);
        return yield* step("total", { success: Schema.Number }, Effect.succeed(first.cups + second.cups));
      }),
    );
    const lab = await openLab(pluginOf({ id: "cafes", workflow: cafe }));
    await lab.push("cafes", "run_cafe");
    // Nobody has taken the run up yet.
    await lab.signal("run_cafe", "order", { cups: 2 });
    await lab.work("one", { workflows: [cafe], queues });
    await vi.waitFor(async () => expect(await lab.journal("run_cafe")).toEqual(["order: completed", "refill: waiting"]), { timeout: 20_000 });
    await vi.waitFor(async () => expect((await lab.view("run_cafe")).leased_by_worker).toBeNull());
    await lab.signal("run_cafe", "refill", { cups: 3 });
    await lab.until("run_cafe", "passed");
    expect((await lab.entry("run_cafe", "total")).outcome).toEqual({ ok: true, value: 5 });
  }, 60_000);

  // @spec INV-WF-098
  it("stops a program that is under way when a signal wins the race against it", async () => {
    const film = workflow("film", { version: 1, input: Nothing }, () =>
      Effect.raceFirst(waitForSignal("stop", Schema.String), step("render", command(node("setTimeout(() => {}, 50_000)")))),
    );
    const lab = await openLab(pluginOf({ id: "films", workflow: film }));
    await lab.push("films", "run_film");
    await lab.work("one", { workflows: [film], queues });
    await vi.waitFor(async () => expect(await lab.journal("run_film")).toEqual(expect.arrayContaining(["stop: waiting", "render: running"])), { timeout: 20_000 });
    await lab.signal("run_film", "stop", "enough");
    await lab.until("run_film", "passed");
    // Nothing came of the program, which would have taken much longer.
    expect((await lab.entries("run_film")).map(({ name, outcome }) => [name, outcome])).toEqual([
      ["stop", { ok: true, value: "enough" }],
      ["render", null],
    ]);
  }, 60_000);

  // @spec INV-DUR-052, INV-DUR-053
  it("is not given a signal that does not fit, and after one it could not read it waits for another", async () => {
    // Only the workflow knows of a check that is code.
    const Pairs = Schema.Struct({ cups: Schema.Number.pipe(Schema.check(Schema.makeFilter((cups: number) => cups % 2 === 0))) });
    const cafe = workflow("cafe", { version: 1, input: Nothing }, () => Effect.map(waitForSignal("order", Pairs), ({ cups }) => cups));
    const lab = await openLab(pluginOf({ id: "cafes", workflow: cafe }));
    await lab.push("cafes", "run_cafe");
    await lab.work("one", { workflows: [cafe], queues });
    await lab.until("run_cafe", "sleeping");
    await expect(lab.signal("run_cafe", "order", { cups: "two" })).rejects.toThrow(/400 .*does not fit/);
    expect(await lab.view("run_cafe")).toMatchObject({ status: "sleeping" });
    await lab.signal("run_cafe", "order", { cups: 3 });
    await lab.until("run_cafe", "failed");
    await lab.post("/v1/runs/run_cafe/resume", {});
    await lab.signal("run_cafe", "order", { cups: 4 });
    await lab.until("run_cafe", "passed");
    expect(await lab.journal("run_cafe")).toEqual(["order: forgotten", "order: completed"]);
  }, 60_000);

  // @spec INV-DUR-051
  it("names a signal that came when the workflow had stopped waiting for it, once the run ends", async () => {
    const note = workflow("note", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        yield* Effect.raceFirst(waitForSignal("stop", Schema.String), step("publish", Effect.succeed("published")));
        return yield* waitForSignal("send", Schema.String);
      }),
    );
    const lab = await openLab(pluginOf({ id: "notes", workflow: note }));
    await lab.push("notes", "run_note");
    await lab.work("one", { workflows: [note], queues });
    await lab.until("run_note", "sleeping");
    await lab.signal("run_note", "stop", "too late");
    await lab.signal("run_note", "send", "now");
    await lab.until("run_note", "passed");
    const events = await (await fetch(`${lab.base}/v1/events/log?runId=run_note&eventType=signals_unused`)).text();
    expect(events).toContain("stop");
  }, 60_000);

  // @spec INV-WF-030
  it("holds no room while it waits, and never has more of a kind of step under way than its worker queue allows", async () => {
    const log = join(tempDir(), "log");
    const shot = (name: string) =>
      step(name, { needs: ["gpu"] }, command(node(`fs.appendFileSync(process.argv[1],"+\\n");setTimeout(()=>fs.appendFileSync(process.argv[1],"-\\n"),150)`, log)));
    const film = workflow("film", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        yield* Effect.all([shot("one"), shot("two")], { concurrency: "unbounded" });
        yield* humanReview("approve");
        return "done";
      }),
    );
    const lab = await openLab(pluginOf({ id: "films", workflow: film }));
    for (const runId of ["run_a", "run_b", "run_c"]) await lab.push("films", runId);
    await lab.work("camera", { workflows: [film], queues: { gpu: 1 } });
    for (const runId of ["run_a", "run_b", "run_c"]) await lab.until(runId, "waiting-human-review");
    expect(linesOf(log)).toEqual(Array.from({ length: 6 }, () => ["+", "-"]).flat());
  }, 60_000);

  // @spec INV-WF-070
  it("lets the run that came first go from clip to clip, and takes the GPU when that one has its film", async () => {
    const log = join(tempDir(), "log");
    const film = workflow("film", { version: 1, input: Nothing }, (_, { runId }) =>
      Effect.gen(function* () {
        const shoot = Effect.tap(command(node("fs.appendFileSync(...process.argv.slice(1))", log, `${runId}\n`)), Effect.sleep("100 millis"));
        const shots = Effect.forEach([1, 2, 3], (n) => step(`clip-${n}`, { needs: ["gpu"] }, shoot));
        // With this under way first, a run waits for the GPU on the worker, right behind the other one.
        const title = step("title", { needs: ["agent"] }, Effect.as(Effect.repeat(Effect.sleep("20 millis"), { until: () => linesOf(log).length >= 6 }), "A title"));
        yield* Effect.all([title, shots], { concurrency: "unbounded" });
        return "done";
      }),
    );
    const lab = await openLab(pluginOf({ id: "films", workflow: film }));
    for (const runId of ["run_a", "run_b"]) await lab.push("films", runId);
    // So many that a busy machine, on which a queue may run half as many, still has room for both.
    await lab.work("camera", { workflows: [film], queues: { gpu: 1, agent: 8 } });
    for (const runId of ["run_a", "run_b"]) await lab.until(runId, "passed");
    const [first, second] = ["run_a", "run_b"].sort((a) => (linesOf(log)[0] === a ? -1 : 1));
    expect(linesOf(log)).toEqual([first, first, first, second, second, second]);
  }, 60_000);

  // @spec INV-WF-018
  it("waits for a run of another factory, which a second worker carries out", async () => {
    const Scene = Schema.Struct({ scene: Schema.Number });
    const clip = workflow("clip", { version: 1, input: Scene, output: Schema.String }, ({ scene }) =>
      step("shoot", { needs: ["gpu"] }, Effect.succeed(`clip ${scene}`)),
    );
    const movie = workflow("movie", { version: 1, input: Nothing }, () =>
      Effect.gen(function* () {
        const clips = yield* Effect.forEach([1, 2], (scene) => runChild(`scene-${scene}`, clip, { factoryId: "clips", title: `Scene ${scene}`, input: { scene } }), {
          concurrency: "unbounded",
        });
        return yield* step("cut", Effect.succeed(clips.join(" + ")));
      }),
    );
    const lab = await openLab(pluginOf({ id: "movies", workflow: movie }, { id: "clips", workflow: clip }));
    await lab.push("movies", "run_movie");
    await lab.work("editor", { workflows: [movie], queues });
    await lab.work("camera", { workflows: [clip], queues: { gpu: 1 } });
    await lab.until("run_movie", "passed");
    expect((await lab.entry("run_movie", "cut")).outcome).toEqual({ ok: true, value: "clip 1 + clip 2" });
    expect((await lab.entry("run_movie", "cut")).workerId).toMatch(/editor$/);
  }, 60_000);
});
