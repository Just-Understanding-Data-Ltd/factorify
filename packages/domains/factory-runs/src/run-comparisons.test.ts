import { makeAnnotations } from "@domains/annotations";
import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, type Schema } from "effect";
import type { Preference, Side } from "@factorify/sdk/protocol";
import { must } from "@factorify/testing/testing";
import { makeDurableWorkflow } from "./durable-workflow";
import { recordArtifact } from "./run-artifacts";
import { chanceOf, makeRunComparisons } from "./run-comparisons";
import { findEntry, finishEntry, startEntry } from "./run-entries";
import { runComparisons } from "./schema";
import { failureCode, holdAtReview, openDurableWorkflowDb, runState, seedRun } from "./testing";

interface Film {
  readonly title?: string;
  readonly factoryId?: string;
  readonly arm?: string;
  readonly version?: string;
  readonly input?: Schema.JsonObject;
  readonly settings?: Schema.JsonObject;
  readonly score?: number;
  readonly createdAt?: string;
  readonly show?: Schema.Json;
  readonly review?: string;
  readonly page?: string;
  readonly files?: ReadonlyArray<string>;
}

const setup = () => {
  const { raw, db } = openDurableWorkflowDb();
  const comparisons = makeRunComparisons(db);

  /** A run that is under way: it has made its film, unless it has no files. */
  const start = (id: string, film: Film = {}) => {
    const { title = "Tides", factoryId = "films", arm = "warm", version = "1.0.0", input = { topic: "tides" }, settings = {}, score = 80, createdAt = "2026-12-21T09:00:00.000Z", files = [`film-of-${id}.mp4`] } = film;
    seedRun(raw, { id, factoryId, score, createdAt });
    const manifest = JSON.stringify({ payload: input, config: settings, factoryVersion: version, workflow: { name: "film", version: 1 } });
    raw.prepare(`UPDATE factory_runs SET title = ?, arm_id = ?, manifest_json = ?, input_sha256 = ?, cost_millicents = 1200 WHERE id = ?`).run(title, arm, manifest, `${title}:${JSON.stringify(input)}`, id);
    for (const name of files) {
      recordArtifact(db, { runId: id, filename: name, mimeType: name.endsWith(".mp4") ? "video/mp4" : "image/png", backend: "local-fs", storageKey: name, uri: `file:///media/${id}/attempt-1/${name}`, sha256: `sha-${name}`, bytes: 10, retentionClass: "final" }, createdAt);
    }
  };
  /** A run whose film waits for a person. Gives the approval that would answer it. */
  const waits = (id: string, film: Film = {}) => {
    start(id, film);
    const { factoryId = "films", review = "look", show, page } = film;
    startEntry(db, { runId: id, name: review, kind: "review", attempt: 1, workerId: "w1", at: "2026-12-21T10:00:00.000Z", wait: { kind: "review", name: review, ...(show === undefined ? {} : { show }), ...(page === undefined ? {} : { page }) } });
    return holdAtReview(db, { runId: id, gateId: review, factoryId });
  };
  /** A run that has passed without a person. */
  const passed = (id: string, film: Film = {}) => {
    start(id, film);
    raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = ?`).run(id);
  };
  const open = (runId: string, withRunId: string) => Effect.map(comparisons.open({ runId, withRunId }), ({ id }) => id);
  const get = (id: string) => Effect.map(comparisons.get(id), (found) => must(found, "the comparison"));
  /** The side a run was put on. */
  const sideOf = (id: string, runId: string): Side => (must(db.select().from(runComparisons).where(eq(runComparisons.id, id)).get(), "the comparison").a_run_id === runId ? "a" : "b");
  const answer = (id: string, better: Preference, more: object = {}) => comparisons.answer({ id, better, reviewer: "ann", ...more });
  const said = (runId: string) => Effect.map(makeAnnotations(db).list({ runId }, { limit: 10 }), ({ annotations }) => annotations);
  return { raw, db, comparisons, start, waits, passed, open, get, sideOf, answer, said };
};

describe("two results side by side", () => {
  // @spec INV-DUR-032
  it.effect("tell nothing of which run they are until the reviewer has answered", () => Effect.gen(function* () {
    const { waits, open, get } = setup();
    waits("run_old", { arm: "opus", version: "1.0.0", score: 61, createdAt: "2026-12-20T08:00:00.000Z", input: { topic: "tides", still: "old.png" }, settings: { model: "opus" } });
    waits("run_new", { arm: "sonnet", version: "2.0.0", score: 93, createdAt: "2026-12-21T09:00:00.000Z", input: { topic: "tides", still: "new.png" }, settings: { model: "sonnet" } });
    const id = yield* open("run_old", "run_new");
    const shown = yield* get(id);
    const file = (side: Side) => ({ files: [{ name: side.toUpperCase(), url: `/v1/comparisons/${id}/files/${side}/1`, mimeType: "video/mp4" }], show: null });
    expect(shown).toEqual({ id, factoryId: "films", title: "Tides", page: null, input: { topic: "tides" }, a: file("a"), b: file("b"), outcome: null });
    // Its id is drawn by chance, so it can hold any digits.
    expect(JSON.stringify(shown).replaceAll(id, "")).not.toMatch(/old|new|opus|sonnet|1\.0\.0|2\.0\.0|61|93|2026/);
  }));

  // @spec INV-DUR-032
  it.effect("are put on sides by chance, and stay there", () => Effect.gen(function* () {
    const { waits, open, sideOf, get } = setup();
    const sides: Array<Side> = [];
    for (let n = 0; n < 40; n++) {
      waits(`one-${n}`, { title: `Film ${n}` });
      waits(`two-${n}`, { title: `Film ${n}` });
      const id = yield* open(`one-${n}`, `two-${n}`);
      sides.push(sideOf(id, `one-${n}`));
      // Whoever opens it again, from either run, goes on with the same one.
      expect(yield* open(`two-${n}`, `one-${n}`)).toBe(id);
      expect(sideOf(id, `one-${n}`)).toBe(sides.at(-1));
      expect((yield* get(id)).outcome).toBeNull();
    }
    expect(new Set(sides)).toEqual(new Set(["a", "b"]));
  }));

  it.effect("have a title only when it is the same, and show several pictures in order", () => Effect.gen(function* () {
    const { waits, open, get, comparisons, sideOf } = setup();
    waits("r1", { title: "Tides", input: { topic: "tides", length: 60 }, files: ["one.png", "two.png"] });
    waits("r2", { title: "Moons", input: { topic: "moons", length: 60 }, files: ["cover.png"] });
    const id = yield* open("r1", "r2");
    const side = sideOf(id, "r1");
    const shown = yield* get(id);
    expect(shown).toMatchObject({ title: null, input: { length: 60 } });
    expect(shown[side].files.map(({ name }) => name)).toEqual([`${side.toUpperCase()} 1`, `${side.toUpperCase()} 2`]);
    expect(yield* comparisons.file(id, side, 2)).toEqual({ runId: "r1", filename: "two.png" });
    expect(yield* failureCode(comparisons.file(id, side, 3))).toBe("not_found");
    expect(yield* failureCode(comparisons.file("cmp_none", "a", 1))).toBe("not_found");
  }));

  it.effect("are shown on the page their workflow asks for, when both ask for the same", () => Effect.gen(function* () {
    const { waits, open, get } = setup();
    waits("r1", { page: "lip-sync" });
    waits("r2", { page: "lip-sync" });
    waits("r3");
    expect(yield* get(yield* open("r1", "r2"))).toMatchObject({ page: "lip-sync" });
    expect(yield* get(yield* open("r1", "r3"))).toMatchObject({ page: null });
  }));

  it.effect("show what was written where there is no film, sound or picture, without what names a file or a run", () => Effect.gen(function* () {
    const { db, start, waits, open, get, sideOf } = setup();
    const file = { uri: "file:///media/r1/attempt-1/notes.md", sha256: "s", mimeType: "text/markdown", bytes: 3 };
    waits("r1", { files: [], show: { text: "The moon pulls the sea.", notes: file, folder: "Kept in runs/r1/out", pages: ["r2://media/runs/r1/p1.html", "One"] } });
    // It shows nothing, so it is what its last step made.
    start("r2", { files: [] });
    startEntry(db, { runId: "r2", name: "draft", kind: "step", attempt: 1, workerId: "w1", at: "2026-12-21T09:30:00.000Z" });
    finishEntry(db, must(findEntry(db, "r2", "draft"), "the step"), { outcome: { ok: true, value: "The sea follows the moon." }, at: "2026-12-21T09:31:00.000Z" });
    holdAtReview(db, { runId: "r2", gateId: "look", factoryId: "films" });
    const id = yield* open("r1", "r2");
    const side = sideOf(id, "r1");
    const shown = yield* get(id);
    expect(shown[side]).toEqual({ files: [], show: { text: "The moon pulls the sea.", folder: "Kept in runs/…/out", pages: ["One"] } });
    expect(shown[side === "a" ? "b" : "a"]).toEqual({ files: [], show: "The sea follows the moon." });
  }));

  it.effect("are two runs of one factory whose work is there to see", () => Effect.gen(function* () {
    const { start, waits, passed, comparisons, open } = setup();
    waits("r1");
    waits("letter", { factoryId: "letters" });
    start("busy");
    passed("done");
    const refused = (runId: string, withRunId: string) => failureCode(comparisons.open({ runId, withRunId }));
    expect(yield* refused("r1", "r1")).toBe("bad_request");
    expect(yield* refused("r1", "letter")).toBe("bad_request");
    expect(yield* refused("r1", "nobody")).toBe("not_found");
    expect(yield* refused("busy", "r1")).toBe("conflict");
    expect(yield* open("r1", "done")).toMatch(/^cmp_/);
    expect(yield* comparisons.get("cmp_none")).toBeUndefined();
  }));
});

describe("the reviewer's answer", () => {
  // @spec INV-DUR-033
  it.effect("is kept once, as what was said of each run", () => Effect.gen(function* () {
    const { raw, waits, open, sideOf, answer, said } = setup();
    waits("r1");
    waits("r2");
    const id = yield* open("r1", "r2");
    const side = sideOf(id, "r1");
    const other = side === "a" ? "b" : "a";
    yield* answer(id, side, { [side]: { note: "She blinks", tags: ["natural"], data: { likeness: 5 } } });
    expect(yield* said("r1")).toMatchObject([{ verdict: "better", reviewer: "ann", note: "She blinks", tags: ["natural"], data: { likeness: 5 }, review: "look", judgePassed: false, comparison: id }]);
    expect(yield* said("r2")).toMatchObject([{ verdict: "worse", reviewer: "ann", note: null, tags: [], data: {}, review: "look", comparison: id }]);

    expect(yield* failureCode(answer(id, other))).toBe("conflict");
    expect(yield* failureCode(answer("cmp_none", "a"))).toBe("not_found");
    expect(yield* said("r1")).toHaveLength(1);
    expect(yield* said("r2")).toHaveLength(1);
    // It judges neither run: what becomes of them is decided afterwards.
    for (const runId of ["r1", "r2"]) expect(runState(raw, runId)).toMatchObject({ status: "waiting-human-review", human_verdict: null });
  }));

  // @spec INV-DUR-033
  it.effect("is kept with what it says of both runs, or not at all", () => Effect.gen(function* () {
    const { raw, waits, open, get, answer, said } = setup();
    waits("r1");
    waits("r2");
    const id = yield* open("r1", "r2");
    raw.exec(`CREATE TRIGGER refuse_second BEFORE INSERT ON annotations WHEN (SELECT COUNT(*) FROM annotations) = 1
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    expect(yield* failureCode(answer(id, "a"))).toBe("db_error");
    expect((yield* get(id)).outcome).toBeNull();
    expect([yield* said("r1"), yield* said("r2")]).toEqual([[], []]);
    raw.exec("DROP TRIGGER refuse_second");
    yield* answer(id, "a");
    expect([(yield* said("r1")).length, (yield* said("r2")).length]).toEqual([1, 1]);
  }));

  it.effect("holds a picture of the run it is said of, and is refused with one of another run", () => Effect.gen(function* () {
    const { db, waits, open, get, sideOf, answer, said } = setup();
    waits("r1");
    waits("r2");
    const id = yield* open("r1", "r2");
    const [side, other] = sideOf(id, "r1") === "a" ? (["a", "b"] as const) : (["b", "a"] as const);
    const { id: artifactId } = recordArtifact(db, { runId: "r1", filename: "blink.png", mimeType: "image/png", backend: "local-fs", storageKey: "blink.png", uri: "file:///uploads/r1/blink.png", sha256: "sha-blink", bytes: 10, retentionClass: "attachment" }, "2026-12-21T11:00:00.000Z");
    const claimed = { artifactId, name: "claimed.png", mimeType: "image/png", url: "https://elsewhere.example/claimed.png", bytes: 1, sha256: "claimed" };

    const refused = yield* Effect.flip(answer(id, side, { [other]: { attachments: [claimed] } }));
    expect(refused).toMatchObject({ code: "bad_request", message: `What is attached to side ${other} is no picture or film of its run` });
    expect((yield* get(id)).outcome).toBeNull();
    expect([yield* said("r1"), yield* said("r2")]).toEqual([[], []]);

    yield* answer(id, side, { [side]: { attachments: [claimed] } });
    expect(yield* said("r1")).toMatchObject([{ verdict: "better", attachments: [{ artifactId, name: "blink.png", url: "/v1/artifacts/r1/blink.png", bytes: 10, sha256: "sha-blink" }] }]);
    expect(yield* said("r2")).toMatchObject([{ verdict: "worse", attachments: [] }]);
  }));

  it.effect("can be that there is no difference", () => Effect.gen(function* () {
    const { waits, open, answer, said } = setup();
    waits("r1");
    waits("r2");
    yield* answer(yield* open("r1", "r2"), "same", { a: { note: "Same take" } });
    expect([...(yield* said("r1")), ...(yield* said("r2"))].map(({ verdict }) => verdict)).toEqual(["same", "same"]);
  }));

  it.effect("reveals which was which, what each was made with, and what still waits", () => Effect.gen(function* () {
    const { db, waits, passed, start, open, get, sideOf, answer } = setup();
    const approval = waits("r1", { arm: "opus", version: "1.0.0", score: 61, createdAt: "2026-12-20T08:00:00.000Z", input: { topic: "tides", script: { opening: "Hi", end: "Bye" } }, settings: { agents: { writer: { model: "opus" } }, tone: "warm" } });
    waits("r2", { arm: "sonnet", version: "2.0.0", input: { topic: "tides", script: { opening: "Hello", end: "Bye" } }, settings: { agents: { writer: { model: "sonnet" } }, tone: "warm" } });
    waits("r3");
    passed("r4");
    start("r5");
    waits("elsewhere", { title: "Moons" });
    const id = yield* open("r1", "r2");
    const side = sideOf(id, "r1");
    const other = side === "a" ? "b" : "a";
    yield* answer(id, other);
    const { outcome } = yield* get(id);
    expect(outcome).toMatchObject({ better: other, reviewer: "ann", toJudge: 2 });
    expect(outcome?.[side]).toEqual({ id: "r1", status: "waiting-human-review", ended: false, armId: "opus", version: "1.0.0", score: 61, costMillicents: 1200, createdAt: "2026-12-20T08:00:00.000Z", approvalId: approval, verdict: null, wentOn: false });
    expect(outcome?.[other]).toMatchObject({ id: "r2", armId: "sonnet", version: "2.0.0" });
    expect(outcome?.differences).toEqual([
      { name: "input.script.opening", [side]: "Hi", [other]: "Hello" },
      { name: "settings.agents.writer.model", [side]: "opus", [other]: "sonnet" },
    ]);

    yield* makeDurableWorkflow(db).resolveApprovalGate(approval, { decision: "rejected", reviewer: "ann" });
    expect((yield* get(id)).outcome?.[side]).toMatchObject({ status: "rejected", ended: true, approvalId: null, verdict: "bad" });
  }));
});

describe("a run that has gone on since it was compared", () => {
  /** The run is made anew and waits at its review again. Gives the new approval. */
  const again = ({ raw, db }: ReturnType<typeof setup>, runId: string) => {
    raw.prepare(`UPDATE factory_runs SET status = 'running', attempts = attempts + 1 WHERE id = ?`).run(runId);
    return holdAtReview(db, { runId, gateId: "look", factoryId: "films" });
  };

  // @spec INV-DUR-033
  it.effect("is not decided about by what was said of it before", () => Effect.gen(function* () {
    const test = setup();
    for (const id of ["r1", "r2"]) test.waits(id);
    test.passed("done");
    const [one, two] = [yield* test.open("r1", "r2"), yield* test.open("r1", "done")];
    for (const id of [one, two]) yield* test.answer(id, "a");
    const seen = (id: string, runId: string) => Effect.map(test.get(id), ({ outcome }) => outcome?.[test.sideOf(id, runId)]);
    expect(yield* seen(two, "done")).toMatchObject({ ended: true, verdict: null, wentOn: false });
    again(test, "r1");
    test.raw.exec(`UPDATE factory_runs SET attempts = attempts + 1 WHERE id = 'done'`);
    expect(yield* seen(one, "r1")).toMatchObject({ approvalId: null, wentOn: true });
    expect(yield* seen(one, "r2")).toMatchObject({ wentOn: false });
    expect(yield* seen(two, "done")).toMatchObject({ ended: true, wentOn: true });
  }));

  // @spec INV-DUR-033, INV-DUR-032
  it.effect.each(["is being made anew", "was made anew"])("is not judged, nor shown, as what it was when it %s", (how) => Effect.gen(function* () {
    const test = setup();
    for (const id of ["r1", "r2"]) test.waits(id);
    const id = yield* test.open("r1", "r2");
    if (how === "was made anew") again(test, "r2");
    else test.raw.exec(`UPDATE factory_runs SET status = 'queued' WHERE id = 'r2'`);
    const refused = [yield* Effect.flip(test.answer(id, "a")), yield* Effect.flip(test.comparisons.get(id)), yield* Effect.flip(test.comparisons.file(id, "a", 1))];
    expect(refused.map(({ code }) => code)).toEqual(["conflict", "conflict", "conflict"]);
    expect(JSON.stringify(refused)).not.toMatch(/r1|r2/);
    expect([yield* test.said("r1"), yield* test.said("r2")]).toEqual([[], []]);
    if (how === "was made anew") expect(yield* test.open("r1", "r2")).not.toBe(id);
  }));

  // A reviewer may have written about A and B already.
  // @spec INV-DUR-032
  it.effect("is on the side that it was on when the two are opened again", () => Effect.gen(function* () {
    const test = setup();
    for (const id of ["r1", "r2"]) test.waits(id);
    const side = test.sideOf(yield* test.open("r1", "r2"), "r1");
    for (const [runId, withRunId] of [["r1", "r2"], ["r2", "r1"], ["r1", "r2"], ["r2", "r1"], ["r1", "r2"], ["r2", "r1"]] as const) {
      again(test, runId);
      expect(test.sideOf(yield* test.open(runId, withRunId), "r1")).toBe(side);
    }
  }));
});

describe("what a run can be compared with", () => {
  const others = (test: ReturnType<typeof setup>, runId: string) => test.comparisons.others(runId);

  // @spec INV-DISPATCH-119
  it.effect("is a result of its own workspace, never one of another or of none, and two of different ones are not put side by side", () => Effect.gen(function* () {
    const test = setup();
    const put = (id: string, workspace: string) => test.raw.prepare(`UPDATE factory_runs SET workspace_id = ? WHERE id = ?`).run(workspace, id);
    for (const id of ["north-1", "south-1", "free-1"]) test.waits(id);
    put("north-1", "north");
    put("south-1", "south");
    expect(yield* Effect.forEach(["north-1", "south-1", "free-1"], (id) => others(test, id))).toMatchObject([{ compareWith: null }, { compareWith: null }, { compareWith: null }]);
    test.waits("north-2");
    put("north-2", "north");
    test.waits("free-2");
    expect(yield* Effect.forEach(["north-1", "south-1", "free-1"], (id) => others(test, id))).toMatchObject([{ compareWith: "north-2" }, { compareWith: null }, { compareWith: "free-2" }]);

    const refused = (runId: string, withRunId: string) => Effect.flip(test.comparisons.open({ runId, withRunId }));
    expect(yield* refused("north-1", "south-1")).toMatchObject({ code: "bad_request", message: "Run north-1 belongs to workspace north and run south-1 to workspace south. Compare two runs of one workspace" });
    expect(yield* refused("free-1", "north-1")).toMatchObject({ code: "bad_request", message: "Run free-1 belongs to no workspace and run north-1 to workspace north. Compare two runs of one workspace" });
    expect(yield* test.open("north-1", "north-2")).toMatch(/^cmp_/);
    expect(yield* test.open("free-1", "free-2")).toMatch(/^cmp_/);
  }));

  it.effect("is another result of its title that waits at the same review: one made from the same input first, then the oldest", () => Effect.gen(function* () {
    const test = setup();
    test.waits("r1", { input: { topic: "tides" }, createdAt: "2026-12-21T09:00:00.000Z" });
    expect(yield* others(test, "r1")).toEqual({ compareWith: null, stillMaking: 0 });
    test.waits("moons", { title: "Moons" });
    test.waits("letter", { factoryId: "letters" });
    test.waits("script", { review: "script" });
    test.passed("finished");
    expect(yield* others(test, "r1")).toMatchObject({ compareWith: null });
    test.waits("r3", { input: { topic: "seas" }, createdAt: "2026-12-21T07:00:00.000Z" });
    test.waits("r2", { input: { topic: "seas" }, createdAt: "2026-12-21T06:00:00.000Z" });
    expect(yield* others(test, "r1")).toMatchObject({ compareWith: "r2" });
    test.waits("r4", { input: { topic: "tides" }, createdAt: "2026-12-21T08:00:00.000Z" });
    expect(yield* others(test, "r1")).toMatchObject({ compareWith: "r4" });
  }));

  it.effect("is, for one that nobody has judged since it finished, another such one", () => Effect.gen(function* () {
    const test = setup();
    test.passed("r1");
    test.passed("r2");
    expect(yield* others(test, "r1")).toMatchObject({ compareWith: "r2" });
    // Sent back at a review, and done since: what it is now, nobody has judged.
    test.raw.prepare(`UPDATE factory_runs SET human_verdict = 'rewind' WHERE id = 'r2'`).run();
    expect(yield* others(test, "r1")).toMatchObject({ compareWith: "r2" });
    expect(yield* others(test, "r2")).toMatchObject({ compareWith: "r1" });
    test.raw.prepare(`UPDATE factory_runs SET human_verdict = 'good' WHERE id = 'r2'`).run();
    expect(yield* others(test, "r1")).toMatchObject({ compareWith: null });
    expect(yield* others(test, "r2")).toMatchObject({ compareWith: null });
    expect(yield* others(test, "nobody")).toEqual({ compareWith: null, stillMaking: 0 });
  }));

  // @spec INV-DUR-033
  it.effect("is not one that a person has compared it with", () => Effect.gen(function* () {
    const test = setup();
    for (const id of ["r1", "r2", "r3"]) test.waits(id);
    const id = yield* test.open("r2", "r1");
    // Not yet answered, so it is still to be done.
    expect(yield* others(test, "r1")).toMatchObject({ compareWith: "r2" });
    yield* test.answer(id, "same");
    expect(yield* others(test, "r1")).toMatchObject({ compareWith: "r3" });
    expect(yield* others(test, "r2")).toMatchObject({ compareWith: "r3" });
    // Picked by hand it can be compared again.
    expect(yield* test.open("r1", "r2")).not.toBe(id);
  }));

  it.effect("may still be under way, which the reviewer is told", () => Effect.gen(function* () {
    const test = setup();
    test.waits("r1");
    test.start("r2");
    test.start("moons", { title: "Moons" });
    test.passed("r3");
    expect(yield* others(test, "r1")).toEqual({ compareWith: null, stillMaking: 1 });
  }));
});

describe("how often each kind of result was preferred", () => {
  it.effect("is counted for each two arms and each two versions that met", () => Effect.gen(function* () {
    const { waits, open, sideOf, answer, comparisons } = setup();
    /** Compares two new results, and prefers the first unless told otherwise. */
    const met = (n: number, one: Film, other: Film, better: "first" | "second" | "same" = "first") => Effect.gen(function* () {
      waits(`one-${n}`, one);
      waits(`two-${n}`, other);
      const id = yield* open(`one-${n}`, `two-${n}`);
      const first = sideOf(id, `one-${n}`);
      yield* answer(id, better === "same" ? "same" : (better === "first") === (first === "a") ? "a" : "b");
    });
    const [old, sonnet, opus] = [{ arm: "opus", version: "1.0.0" }, { arm: "sonnet", version: "2.0.0" }, { arm: "opus", version: "2.0.0" }];
    yield* met(1, sonnet, old);
    yield* met(2, sonnet, old);
    yield* met(3, sonnet, old, "second");
    yield* met(4, sonnet, old, "same");
    yield* met(5, opus, old);
    yield* met(6, { factoryId: "letters", arm: "kind" }, { factoryId: "letters", arm: "stern" });
    waits("open-1");
    waits("open-2");
    yield* open("open-1", "open-2");

    const films = yield* comparisons.contests("films");
    expect(films).toEqual([
      { factoryId: "films", by: "arm", one: "sonnet", other: "opus", oneBetter: 2, otherBetter: 1, same: 1, chance: 1 },
      { factoryId: "films", by: "version", one: "2.0.0", other: "1.0.0", oneBetter: 3, otherBetter: 1, same: 1, chance: 0.625 },
    ]);
    expect(yield* comparisons.contests()).toHaveLength(3);
  }));

  it.effect("is counted, and each comparison shown, when what a run was made with cannot be read", () => Effect.gen(function* () {
    const { raw, waits, open, get, sideOf, answer, comparisons } = setup();
    waits("r1", { arm: "opus", version: "1.0.0" });
    waits("r2", { arm: "sonnet", version: "2.0.0" });
    const id = yield* open("r1", "r2");
    raw.prepare(`UPDATE factory_runs SET manifest_json = '{"config":' WHERE id = 'r1'`).run();
    const [broken, whole] = sideOf(id, "r1") === "a" ? (["a", "b"] as const) : (["b", "a"] as const);
    yield* answer(id, whole);
    expect(yield* comparisons.contests()).toMatchObject([{ by: "arm", one: "sonnet", other: "opus", oneBetter: 1 }]);
    expect((yield* get(id)).outcome).toMatchObject({ [broken]: { id: "r1", version: null }, [whole]: { id: "r2", version: "2.0.0" } });
  }));

  it("says how likely it is that chance alone did it", () => {
    expect(chanceOf(0, 0)).toBe(1);
    expect(chanceOf(5, 5)).toBe(1);
    expect(chanceOf(5, 0)).toBeCloseTo(0.0625);
    expect(chanceOf(1, 9)).toBeCloseTo(0.0215, 3);
    expect(chanceOf(15, 6)).toBeCloseTo(0.0784, 3);
    expect(chanceOf(900, 1100)).toBeLessThan(0.0001);
  });
});
