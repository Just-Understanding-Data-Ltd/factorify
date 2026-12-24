import { pruneClosedRunHistory } from "@domains/factory-runs";
import { DAY_MS } from "@factorify/runtime";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { locateRunArtifact } from "../artifacts";
import { runMigrations } from "../../platform/db/migrations";
import { failed, later, ok, t, useWorkflowTest } from "./testing";

useWorkflowTest();

const prune = () => pruneClosedRunHistory(t.db.orm, { now: new Date(), retainDays: 90, batchSize: 50 });
const row = (runId: string) => ({ ...t.db.raw.prepare(`SELECT * FROM factory_runs WHERE id = ?`).get(runId) });

/** The run finished a film and failed at the upload. */
const failAfterFilm = Effect.fnUntraced(function* (runId: string) {
  yield* t.push(runId);
  const run = yield* t.take(runId);
  yield* run.step("film");
  yield* run.startStep("upload");
  yield* run.finishStep("upload", failed("no_network"));
  yield* run.finish(failed("no_network"));
});

describe("a run whose history retention deleted", () => {
  // @spec INV-DUR-050
  it("is not resumed, for it would do again what it had finished", () => Effect.runPromise(Effect.gen(function* () {
    yield* failAfterFilm("r1");
    later(91 * DAY_MS);
    yield* prune();
    const before = row("r1");
    for (const step of [undefined, "film"]) {
      const refused = yield* Effect.flip(t.resume("r1", step));
      expect(refused).toMatchObject({
        code: "conflict",
        message: 'The history of run "r1" was deleted, so it cannot go on from where it was. Queue its input again as a new run',
      });
    }
    expect(row("r1")).toEqual(before);
    expect(yield* t.claim()).toBeNull();
  })));

  // @spec INV-DUR-050
  it("is resumed while its history is there, and after it when no step had finished", () => Effect.runPromise(Effect.gen(function* () {
    yield* failAfterFilm("kept");
    yield* t.push("r2");
    yield* (yield* t.take("r2")).finish(failed("bad_input"));
    later(91 * DAY_MS);
    yield* t.resume("kept");
    yield* prune();
    // A start of the control plane marks nothing that retention did not.
    yield* runMigrations(t.db);
    yield* t.resume("r2");
    expect([t.runRow("kept").status, t.runRow("r2").status]).toEqual(["queued", "queued"]);
  })));

  // @spec INV-DUR-050
  it("is known as such when its history was deleted before that was noted with the run", () => Effect.runPromise(Effect.gen(function* () {
    yield* failAfterFilm("pruned");
    yield* failAfterFilm("kept");
    yield* t.push("never-started");
    t.db.raw.exec(`DELETE FROM run_activities WHERE run_id = 'pruned'; DELETE FROM workflow_journal WHERE run_id = 'pruned'; ALTER TABLE factory_runs DROP COLUMN history_pruned_at`);
    yield* runMigrations(t.db);
    expect(yield* t.code(t.resume("pruned"))).toBe("conflict");
    expect(yield* t.code(t.resume("kept"))).toBe("succeeded");
    expect(row("never-started")["history_pruned_at"]).toBeNull();
  })));

  // @spec INV-DISPATCH-024, INV-WF-043
  it("keeps the files it made and what was decided on it", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.ask({ kind: "review", name: "approve" });
    yield* run.waitFor("approve");
    yield* t.decide("r1", "approve", "approved");
    yield* (yield* t.take("r1")).finish(ok("the text"));
    later(91 * DAY_MS);
    expect((yield* prune()).prunedRuns).toBe(1);
    const names = t.db.raw.prepare(`SELECT filename FROM artifacts WHERE run_id = 'r1'`).all().map((each) => String(each["filename"]));
    expect(names).toHaveLength(1);
    expect((yield* locateRunArtifact(t.deps, "r1", names[0] ?? "")).source).toMatchObject({ kind: "local", size: 8 });
    expect(t.db.raw.prepare(`SELECT gate_id, status FROM approval_gates WHERE run_id = 'r1'`).all().map((each) => ({ ...each }))).toEqual([{ gate_id: "approve", status: "resolved" }]);
  })));

  // @spec INV-DISPATCH-024
  it("still gives its result to the parent that waits for a review", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const parent = yield* t.take("r1");
    yield* parent.ask({ kind: "child", name: "clip", factoryId: "fac", title: "Clip", input: {} });
    yield* parent.waitFor("clip");
    const clip = yield* t.claim();
    const child = t.attemptOf(clip?.id ?? "", 1);
    yield* child.finish(ok("clip.mp4"));
    const again = yield* t.take("r1");
    yield* again.ask({ kind: "review", name: "approve" });
    yield* again.waitFor("approve");
    later(91 * DAY_MS);
    expect((yield* prune()).prunedRuns).toBe(1);
    yield* t.decide("r1", "approve", "approved");
    const last = yield* t.take("r1");
    const { finished } = yield* last.open();
    expect(finished.find(({ name }) => name === "clip")).toMatchObject({ outcome: ok("clip.mp4") });
    expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs`).get()).toEqual({ n: 2 });
  })));
});
