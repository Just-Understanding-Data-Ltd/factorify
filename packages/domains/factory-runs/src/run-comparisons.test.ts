import { describe, expect, it } from "vitest";
import { makeAnnotations } from "@domains/annotations";
import { eq } from "drizzle-orm";
import { Effect, type Schema } from "effect";
import type { Preference, Side } from "@factorify/sdk/protocol";
import { must, run } from "@factorify/testing/testing";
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
  const open = async (runId: string, withRunId: string) => (await run(comparisons.open({ runId, withRunId }))).id;
  const get = async (id: string) => must(await run(comparisons.get(id)), "the comparison");
  /** The side a run was put on. */
  const sideOf = (id: string, runId: string): Side => (must(db.select().from(runComparisons).where(eq(runComparisons.id, id)).get(), "the comparison").a_run_id === runId ? "a" : "b");
  const answer = (id: string, better: Preference, more: object = {}) => comparisons.answer({ id, better, reviewer: "ann", ...more });
  const said = async (runId: string) => (await run(makeAnnotations(db).list({ runId }, { limit: 10 }))).annotations;
  return { raw, db, comparisons, start, waits, passed, open, get, sideOf, answer, said };
};

describe("two results side by side", () => {
  // @spec INV-DUR-032
  it("tell nothing of which run they are until the reviewer has answered", async () => {
    const { waits, open, get } = setup();
    waits("run_old", { arm: "opus", version: "1.0.0", score: 61, createdAt: "2026-12-20T08:00:00.000Z", input: { topic: "tides", still: "old.png" }, settings: { model: "opus" } });
    waits("run_new", { arm: "sonnet", version: "2.0.0", score: 93, createdAt: "2026-12-21T09:00:00.000Z", input: { topic: "tides", still: "new.png" }, settings: { model: "sonnet" } });
    const id = await open("run_old", "run_new");
    const shown = await get(id);
    const file = (side: Side) => ({ files: [{ name: side.toUpperCase(), url: `/v1/comparisons/${id}/files/${side}/1`, mimeType: "video/mp4" }], show: null });
    expect(shown).toEqual({ id, factoryId: "films", title: "Tides", page: null, input: { topic: "tides" }, a: file("a"), b: file("b"), outcome: null });
    // Its id is drawn by chance, so it can hold any digits.
    expect(JSON.stringify(shown).replaceAll(id, "")).not.toMatch(/old|new|opus|sonnet|1\.0\.0|2\.0\.0|61|93|2026/);
  });

  // @spec INV-DUR-032
  it("are put on sides by chance, and stay there", async () => {
    const { waits, open, sideOf, get } = setup();
    const sides: Array<Side> = [];
    for (let n = 0; n < 40; n++) {
      waits(`one-${n}`, { title: `Film ${n}` });
      waits(`two-${n}`, { title: `Film ${n}` });
      const id = await open(`one-${n}`, `two-${n}`);
      sides.push(sideOf(id, `one-${n}`));
      // Whoever opens it again, from either run, goes on with the same one.
      expect(await open(`two-${n}`, `one-${n}`)).toBe(id);
      expect(sideOf(id, `one-${n}`)).toBe(sides.at(-1));
      expect((await get(id)).outcome).toBeNull();
    }
    expect(new Set(sides)).toEqual(new Set(["a", "b"]));
  });

  it("have a title only when it is the same, and show several pictures in order", async () => {
    const { waits, open, get, comparisons, sideOf } = setup();
    waits("r1", { title: "Tides", input: { topic: "tides", length: 60 }, files: ["one.png", "two.png"] });
    waits("r2", { title: "Moons", input: { topic: "moons", length: 60 }, files: ["cover.png"] });
    const id = await open("r1", "r2");
    const side = sideOf(id, "r1");
    const shown = await get(id);
    expect(shown).toMatchObject({ title: null, input: { length: 60 } });
    expect(shown[side].files.map(({ name }) => name)).toEqual([`${side.toUpperCase()} 1`, `${side.toUpperCase()} 2`]);
    expect(await run(comparisons.file(id, side, 2))).toEqual({ runId: "r1", filename: "two.png" });
    expect(await failureCode(comparisons.file(id, side, 3))).toBe("not_found");
    expect(await failureCode(comparisons.file("cmp_none", "a", 1))).toBe("not_found");
  });

  it("are shown on the page their workflow asks for, when both ask for the same", async () => {
    const { waits, open, get } = setup();
    waits("r1", { page: "lip-sync" });
    waits("r2", { page: "lip-sync" });
    waits("r3");
    expect(await get(await open("r1", "r2"))).toMatchObject({ page: "lip-sync" });
    expect(await get(await open("r1", "r3"))).toMatchObject({ page: null });
  });

  it("show what was written where there is no film, sound or picture, without what names a file or a run", async () => {
    const { db, start, waits, open, get, sideOf } = setup();
    const file = { uri: "file:///media/r1/attempt-1/notes.md", sha256: "s", mimeType: "text/markdown", bytes: 3 };
    waits("r1", { files: [], show: { text: "The moon pulls the sea.", notes: file, folder: "Kept in runs/r1/out", pages: ["r2://media/runs/r1/p1.html", "One"] } });
    // It shows nothing, so it is what its last step made.
    start("r2", { files: [] });
    startEntry(db, { runId: "r2", name: "draft", kind: "step", attempt: 1, workerId: "w1", at: "2026-12-21T09:30:00.000Z" });
    finishEntry(db, must(findEntry(db, "r2", "draft"), "the step"), { outcome: { ok: true, value: "The sea follows the moon." }, at: "2026-12-21T09:31:00.000Z" });
    holdAtReview(db, { runId: "r2", gateId: "look", factoryId: "films" });
    const id = await open("r1", "r2");
    const side = sideOf(id, "r1");
    const shown = await get(id);
    expect(shown[side]).toEqual({ files: [], show: { text: "The moon pulls the sea.", folder: "Kept in runs/…/out", pages: ["One"] } });
    expect(shown[side === "a" ? "b" : "a"]).toEqual({ files: [], show: "The sea follows the moon." });
  });

  it("are two runs of one factory whose work is there to see", async () => {
    const { start, waits, passed, comparisons, open } = setup();
    waits("r1");
    waits("letter", { factoryId: "letters" });
    start("busy");
    passed("done");
    const refused = (runId: string, withRunId: string) => failureCode(comparisons.open({ runId, withRunId }));
    expect(await refused("r1", "r1")).toBe("bad_request");
    expect(await refused("r1", "letter")).toBe("bad_request");
    expect(await refused("r1", "nobody")).toBe("not_found");
    expect(await refused("busy", "r1")).toBe("conflict");
    expect(await open("r1", "done")).toMatch(/^cmp_/);
    expect(await run(comparisons.get("cmp_none"))).toBeUndefined();
  });
});

describe("the reviewer's answer", () => {
  // @spec INV-DUR-033
  it("is kept once, as what was said of each run", async () => {
    const { raw, waits, open, sideOf, answer, said } = setup();
    waits("r1");
    waits("r2");
    const id = await open("r1", "r2");
    const side = sideOf(id, "r1");
    const other = side === "a" ? "b" : "a";
    await run(answer(id, side, { [side]: { note: "She blinks", tags: ["natural"], data: { likeness: 5 } } }));
    expect(await said("r1")).toMatchObject([{ verdict: "better", reviewer: "ann", note: "She blinks", tags: ["natural"], data: { likeness: 5 }, review: "look", judgePassed: false, comparison: id }]);
    expect(await said("r2")).toMatchObject([{ verdict: "worse", reviewer: "ann", note: null, tags: [], data: {}, review: "look", comparison: id }]);

    expect(await failureCode(answer(id, other))).toBe("conflict");
    expect(await failureCode(answer("cmp_none", "a"))).toBe("not_found");
    expect(await said("r1")).toHaveLength(1);
    expect(await said("r2")).toHaveLength(1);
    // It judges neither run: what becomes of them is decided afterwards.
    for (const runId of ["r1", "r2"]) expect(runState(raw, runId)).toMatchObject({ status: "waiting-human-review", human_verdict: null });
  });

  // @spec INV-DUR-033
  it("is kept with what it says of both runs, or not at all", async () => {
    const { raw, waits, open, get, answer, said } = setup();
    waits("r1");
    waits("r2");
    const id = await open("r1", "r2");
    raw.exec(`CREATE TRIGGER refuse_second BEFORE INSERT ON annotations WHEN (SELECT COUNT(*) FROM annotations) = 1
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    expect(await failureCode(answer(id, "a"))).toBe("db_error");
    expect((await get(id)).outcome).toBeNull();
    expect([await said("r1"), await said("r2")]).toEqual([[], []]);
    raw.exec("DROP TRIGGER refuse_second");
    await run(answer(id, "a"));
    expect([(await said("r1")).length, (await said("r2")).length]).toEqual([1, 1]);
  });

  it("can be that there is no difference", async () => {
    const { waits, open, answer, said } = setup();
    waits("r1");
    waits("r2");
    await run(answer(await open("r1", "r2"), "same", { a: { note: "Same take" } }));
    expect([...(await said("r1")), ...(await said("r2"))].map(({ verdict }) => verdict)).toEqual(["same", "same"]);
  });

  it("reveals which was which, what each was made with, and what still waits", async () => {
    const { db, waits, passed, start, open, get, sideOf, answer } = setup();
    const approval = waits("r1", { arm: "opus", version: "1.0.0", score: 61, createdAt: "2026-12-20T08:00:00.000Z", input: { topic: "tides", script: { opening: "Hi", end: "Bye" } }, settings: { agents: { writer: { model: "opus" } }, tone: "warm" } });
    waits("r2", { arm: "sonnet", version: "2.0.0", input: { topic: "tides", script: { opening: "Hello", end: "Bye" } }, settings: { agents: { writer: { model: "sonnet" } }, tone: "warm" } });
    waits("r3");
    passed("r4");
    start("r5");
    waits("elsewhere", { title: "Moons" });
    const id = await open("r1", "r2");
    const side = sideOf(id, "r1");
    const other = side === "a" ? "b" : "a";
    await run(answer(id, other));
    const { outcome } = await get(id);
    expect(outcome).toMatchObject({ better: other, reviewer: "ann", toJudge: 2 });
    expect(outcome?.[side]).toEqual({ id: "r1", status: "waiting-human-review", ended: false, armId: "opus", version: "1.0.0", score: 61, costMillicents: 1200, createdAt: "2026-12-20T08:00:00.000Z", approvalId: approval, verdict: null, wentOn: false });
    expect(outcome?.[other]).toMatchObject({ id: "r2", armId: "sonnet", version: "2.0.0" });
    expect(outcome?.differences).toEqual([
      { name: "input.script.opening", [side]: "Hi", [other]: "Hello" },
      { name: "settings.agents.writer.model", [side]: "opus", [other]: "sonnet" },
    ]);

    await run(makeDurableWorkflow(db).resolveApprovalGate(approval, { decision: "rejected", reviewer: "ann" }));
    expect((await get(id)).outcome?.[side]).toMatchObject({ status: "rejected", ended: true, approvalId: null, verdict: "bad" });
  });
});

describe("a run that has gone on since it was compared", () => {
  /** The run is made anew and waits at its review again. Gives the new approval. */
  const again = ({ raw, db }: ReturnType<typeof setup>, runId: string) => {
    raw.prepare(`UPDATE factory_runs SET status = 'running', attempts = attempts + 1 WHERE id = ?`).run(runId);
    return holdAtReview(db, { runId, gateId: "look", factoryId: "films" });
  };

  // @spec INV-DUR-033
  it("is not decided about by what was said of it before", async () => {
    const test = setup();
    for (const id of ["r1", "r2"]) test.waits(id);
    test.passed("done");
    const [one, two] = [await test.open("r1", "r2"), await test.open("r1", "done")];
    for (const id of [one, two]) await run(test.answer(id, "a"));
    const seen = async (id: string, runId: string) => (await test.get(id)).outcome?.[test.sideOf(id, runId)];
    expect(await seen(two, "done")).toMatchObject({ ended: true, verdict: null, wentOn: false });
    again(test, "r1");
    test.raw.exec(`UPDATE factory_runs SET attempts = attempts + 1 WHERE id = 'done'`);
    expect(await seen(one, "r1")).toMatchObject({ approvalId: null, wentOn: true });
    expect(await seen(one, "r2")).toMatchObject({ wentOn: false });
    expect(await seen(two, "done")).toMatchObject({ ended: true, wentOn: true });
  });

  // @spec INV-DUR-033, INV-DUR-032
  it.each(["is being made anew", "was made anew"])("is not judged, nor shown, as what it was when it %s", async (how) => {
    const test = setup();
    for (const id of ["r1", "r2"]) test.waits(id);
    const id = await test.open("r1", "r2");
    if (how === "was made anew") again(test, "r2");
    else test.raw.exec(`UPDATE factory_runs SET status = 'queued' WHERE id = 'r2'`);
    const refused = [await run(Effect.flip(test.answer(id, "a"))), await run(Effect.flip(test.comparisons.get(id))), await run(Effect.flip(test.comparisons.file(id, "a", 1)))];
    expect(refused.map(({ code }) => code)).toEqual(["conflict", "conflict", "conflict"]);
    expect(JSON.stringify(refused)).not.toMatch(/r1|r2/);
    expect([await test.said("r1"), await test.said("r2")]).toEqual([[], []]);
    if (how === "was made anew") expect(await test.open("r1", "r2")).not.toBe(id);
  });

  // Whoever was comparing the two has written about A and about B.
  // @spec INV-DUR-032
  it("is on the side that it was on when the two are opened again", async () => {
    const test = setup();
    for (const id of ["r1", "r2"]) test.waits(id);
    const side = test.sideOf(await test.open("r1", "r2"), "r1");
    for (const [runId, withRunId] of [["r1", "r2"], ["r2", "r1"], ["r1", "r2"], ["r2", "r1"], ["r1", "r2"], ["r2", "r1"]] as const) {
      again(test, runId);
      expect(test.sideOf(await test.open(runId, withRunId), "r1")).toBe(side);
    }
  });
});

describe("what a run can be compared with", () => {
  const others = (test: ReturnType<typeof setup>, runId: string) => run(test.comparisons.others(runId));

  it("is another result of its title that waits at the same review: one made from the same input first, then the oldest", async () => {
    const test = setup();
    test.waits("r1", { input: { topic: "tides" }, createdAt: "2026-12-21T09:00:00.000Z" });
    expect(await others(test, "r1")).toEqual({ compareWith: null, stillMaking: 0 });
    test.waits("moons", { title: "Moons" });
    test.waits("letter", { factoryId: "letters" });
    test.waits("script", { review: "script" });
    test.passed("finished");
    expect(await others(test, "r1")).toMatchObject({ compareWith: null });
    test.waits("r3", { input: { topic: "seas" }, createdAt: "2026-12-21T07:00:00.000Z" });
    test.waits("r2", { input: { topic: "seas" }, createdAt: "2026-12-21T06:00:00.000Z" });
    expect(await others(test, "r1")).toMatchObject({ compareWith: "r2" });
    test.waits("r4", { input: { topic: "tides" }, createdAt: "2026-12-21T08:00:00.000Z" });
    expect(await others(test, "r1")).toMatchObject({ compareWith: "r4" });
  });

  it("is, for one that nobody has judged since it finished, another such one", async () => {
    const test = setup();
    test.passed("r1");
    test.passed("r2");
    expect(await others(test, "r1")).toMatchObject({ compareWith: "r2" });
    // Sent back at a review, and done since: what it is now, nobody has judged.
    test.raw.prepare(`UPDATE factory_runs SET human_verdict = 'rewind' WHERE id = 'r2'`).run();
    expect(await others(test, "r1")).toMatchObject({ compareWith: "r2" });
    expect(await others(test, "r2")).toMatchObject({ compareWith: "r1" });
    test.raw.prepare(`UPDATE factory_runs SET human_verdict = 'good' WHERE id = 'r2'`).run();
    expect(await others(test, "r1")).toMatchObject({ compareWith: null });
    expect(await others(test, "r2")).toMatchObject({ compareWith: null });
    expect(await others(test, "nobody")).toEqual({ compareWith: null, stillMaking: 0 });
  });

  // @spec INV-DUR-033
  it("is not one that a person has compared it with", async () => {
    const test = setup();
    for (const id of ["r1", "r2", "r3"]) test.waits(id);
    const id = await test.open("r2", "r1");
    // Not yet answered, so it is still to be done.
    expect(await others(test, "r1")).toMatchObject({ compareWith: "r2" });
    await run(test.answer(id, "same"));
    expect(await others(test, "r1")).toMatchObject({ compareWith: "r3" });
    expect(await others(test, "r2")).toMatchObject({ compareWith: "r3" });
    // Picked by hand it can be compared again.
    expect(await test.open("r1", "r2")).not.toBe(id);
  });

  it("may still be under way, which the reviewer is told", async () => {
    const test = setup();
    test.waits("r1");
    test.start("r2");
    test.start("moons", { title: "Moons" });
    test.passed("r3");
    expect(await others(test, "r1")).toEqual({ compareWith: null, stillMaking: 1 });
  });
});

describe("how often each kind of result was preferred", () => {
  it("is counted for each two arms and each two versions that met", async () => {
    const { waits, open, sideOf, answer, comparisons } = setup();
    /** Compares two new results, and prefers the first unless told otherwise. */
    const met = async (n: number, one: Film, other: Film, better: "first" | "second" | "same" = "first") => {
      waits(`one-${n}`, one);
      waits(`two-${n}`, other);
      const id = await open(`one-${n}`, `two-${n}`);
      const first = sideOf(id, `one-${n}`);
      await run(answer(id, better === "same" ? "same" : (better === "first") === (first === "a") ? "a" : "b"));
    };
    const [old, sonnet, opus] = [{ arm: "opus", version: "1.0.0" }, { arm: "sonnet", version: "2.0.0" }, { arm: "opus", version: "2.0.0" }];
    await met(1, sonnet, old);
    await met(2, sonnet, old);
    await met(3, sonnet, old, "second");
    await met(4, sonnet, old, "same");
    await met(5, opus, old);
    await met(6, { factoryId: "letters", arm: "kind" }, { factoryId: "letters", arm: "stern" });
    waits("open-1");
    waits("open-2");
    await open("open-1", "open-2");

    const films = await run(comparisons.contests("films"));
    expect(films).toEqual([
      { factoryId: "films", by: "arm", one: "sonnet", other: "opus", oneBetter: 2, otherBetter: 1, same: 1, chance: 1 },
      { factoryId: "films", by: "version", one: "2.0.0", other: "1.0.0", oneBetter: 3, otherBetter: 1, same: 1, chance: 0.625 },
    ]);
    expect(await run(comparisons.contests())).toHaveLength(3);
  });

  it("is counted, and each comparison shown, when what a run was made with cannot be read", async () => {
    const { raw, waits, open, get, sideOf, answer, comparisons } = setup();
    waits("r1", { arm: "opus", version: "1.0.0" });
    waits("r2", { arm: "sonnet", version: "2.0.0" });
    const id = await open("r1", "r2");
    raw.prepare(`UPDATE factory_runs SET manifest_json = '{"config":' WHERE id = 'r1'`).run();
    const [broken, whole] = sideOf(id, "r1") === "a" ? (["a", "b"] as const) : (["b", "a"] as const);
    await run(answer(id, whole));
    expect(await run(comparisons.contests())).toMatchObject([{ by: "arm", one: "sonnet", other: "opus", oneBetter: 1 }]);
    expect((await get(id)).outcome).toMatchObject({ [broken]: { id: "r1", version: null }, [whole]: { id: "r2", version: "2.0.0" } });
  });

  it("says how likely it is that chance alone did it", () => {
    expect(chanceOf(0, 0)).toBe(1);
    expect(chanceOf(5, 5)).toBe(1);
    expect(chanceOf(5, 0)).toBeCloseTo(0.0625);
    expect(chanceOf(1, 9)).toBeCloseTo(0.0215, 3);
    expect(chanceOf(15, 6)).toBeCloseTo(0.0784, 3);
    expect(chanceOf(900, 1100)).toBeLessThan(0.0001);
  });
});
