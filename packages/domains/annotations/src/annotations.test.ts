import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { openTestDb } from "@factorify/testing/testing";
import { type AnnotationFilter, insertAnnotation, lastVerdictOn, makeAnnotations, type NewAnnotation } from "./annotations";
import { annotations } from "./schema";

const setup = () => {
  const { raw, db } = openTestDb(annotations);
  // The runs domain's table; only its title is read here.
  raw.exec(`CREATE TABLE factory_runs (id TEXT PRIMARY KEY, title TEXT NOT NULL);
    INSERT INTO factory_runs VALUES ('r1', 'Opposites trap'), ('r2', 'Row and column'), ('r3', '100% proof')`);
  let minute = 0;
  const say = (more: Partial<NewAnnotation> = {}) => {
    minute += 1;
    const createdAt = `2026-12-21T00:${String(minute).padStart(2, "0")}:00.000Z`;
    return insertAnnotation(db, { runId: "r1", factoryId: "films", verdict: "good", reviewer: "ann", aiPassed: null, createdAt, ...more });
  };
  const service = makeAnnotations(db);
  const found = (filter: AnnotationFilter) => Effect.map(service.list(filter, { limit: 50 }), ({ annotations }) => annotations.map(({ id }) => id));
  return { db, service, say, found };
};

describe("annotations", () => {
  it.effect("keeps what people say about any run in one place, each with the fields of its own review page", () => Effect.gen(function* () {
    const { service, say } = setup();
    const attachments = [{ artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/r1/art_1/content", bytes: 10, sha256: "sha-hands" }];
    say({ runId: "r1", review: "cut", verdict: "rewind", note: "Fix the hands", tags: ["hands"], data: { likeness: 2, faults: ["Lip sync"] }, attachments, aiPassed: 1 });
    say({ runId: "a1", factoryId: "articles", verdict: "note", reviewer: "bob", data: { clearest: "Intro" }, aiPassed: 0 });
    const { annotations: all, hasMore } = yield* service.list({}, { limit: 50 });
    expect(all.map(({ id }) => id)).toEqual([expect.stringMatching(/^ann_/), expect.stringMatching(/^ann_/)]);
    expect(all).toEqual([
      expect.objectContaining({ runId: "a1", runTitle: "a1", factoryId: "articles", verdict: "note", reviewer: "bob", note: null, tags: [], review: null, data: { clearest: "Intro" }, attachments: [], judgePassed: false }),
      {
        id: all[1]?.id,
        runId: "r1",
        runTitle: "Opposites trap",
        factoryId: "films",
        verdict: "rewind",
        reviewer: "ann",
        note: "Fix the hands",
        tags: ["hands"],
        review: "cut",
        data: { likeness: 2, faults: ["Lip sync"] },
        attachments,
        judgePassed: true,
        comparison: null,
        createdAt: "2026-12-21T00:01:00.000Z",
      },
    ]);
    expect(hasMore).toBe(false);
  }));

  it("knows what the last person to judge a run said of it, past what says nothing of whether it is good", () => {
    const { db, say } = setup();
    expect(lastVerdictOn(db, "r1")).toBeUndefined();
    say({ verdict: "bad" });
    say({ runId: "r2", verdict: "rewind" });
    say({ verdict: "good", review: "cut" });
    say({ verdict: "note", note: "Watch it again" });
    say({ verdict: "worse", comparison: "cmp-1" });
    expect(lastVerdictOn(db, "r1")).toEqual({ verdict: "good", review: "cut", at: "2026-12-21T00:03:00.000Z" });
    const at = "2026-12-21T00:03:00.000Z";
    say({ verdict: "bad", createdAt: at });
    expect(lastVerdictOn(db, "r1")).toEqual({ verdict: "bad", review: null, at });
  });

  it.effect("finds them by factory, run, verdict, reviewer, review, tag, time and text", () => Effect.gen(function* () {
    const { say, found } = setup();
    const film = say({ review: "cut", verdict: "rewind", note: "Fix the HANDS", tags: ["hands", "pacing"], data: { faults: ["Lip sync"] } });
    const other = say({ runId: "r2", verdict: "bad", tags: ["hands-off"] });
    const proof = say({ runId: "r3", reviewer: "bob", tags: ["100%"] });
    const article = say({ runId: "a1", factoryId: "articles", verdict: "note", note: "A 'quoted' line" });

    expect(yield* found({})).toEqual([article, proof, other, film]);
    expect(yield* found({ factoryId: "films" })).toEqual([proof, other, film]);
    expect(yield* found({ runId: "r1" })).toEqual([film]);
    expect(yield* found({ verdict: "bad" })).toEqual([other]);
    expect(yield* found({ reviewer: "bob" })).toEqual([proof]);
    expect(yield* found({ review: "cut" })).toEqual([film]);
    // A whole tag, not a part of one.
    expect(yield* found({ tag: "hands" })).toEqual([film]);
    expect(yield* found({ factoryId: "films", verdict: "rewind", tag: "pacing" })).toEqual([film]);
    // Text is looked for in the note, the tags, the page's own fields, and the run's title and id.
    expect(yield* found({ search: "hands" })).toEqual([other, film]);
    expect(yield* found({ search: "lip SYNC" })).toEqual([film]);
    expect(yield* found({ search: "row and" })).toEqual([other]);
    expect(yield* found({ search: "a1" })).toEqual([article]);
    expect(yield* found({ search: "'quoted'" })).toEqual([article]);
    // The times of two spans that follow each other have none twice.
    const minute = (n: number) => `2026-12-21T00:0${n}:00.000Z`;
    expect(yield* found({ within: { since: minute(0), until: minute(2) } })).toEqual([other, film]);
    expect(yield* found({ factoryId: "films", within: { since: minute(2), until: minute(4) } })).toEqual([proof]);
    // Not a pattern.
    expect(yield* found({ search: "0%" })).toEqual([proof]);
    expect(yield* found({ search: "_" })).toEqual([]);
    expect(yield* found({ search: "  " })).toHaveLength(4);
  }));

  it.effect("gives them a page at a time, newest first, also when several were given at the same moment", () => Effect.gen(function* () {
    const { service, say } = setup();
    const createdAt = "2026-12-21T09:00:00.000Z";
    const ids = [say({ createdAt }), say({ createdAt }), say({ createdAt }), say({ createdAt: "2026-12-21T08:00:00.000Z" })];
    const first = yield* service.list({}, { limit: 2 });
    expect(first.hasMore).toBe(true);
    const last = first.annotations.at(-1);
    const second = yield* service.list({}, { limit: 2, after: { createdAt: last?.createdAt ?? "", id: last?.id ?? "" } });
    expect(second.hasMore).toBe(false);
    expect([...first.annotations, ...second.annotations].map(({ id }) => id).sort()).toEqual([...ids].sort());
    expect(second.annotations.at(-1)?.id).toBe(ids[3]);
  }));

  it.effect("counts them, and compares verdicts with the judge's, whatever the page holds", () => Effect.gen(function* () {
    const { service, say } = setup();
    say({ aiPassed: 1 });
    say({ verdict: "rewind", review: "cut", aiPassed: 1 });
    say({ runId: "r2", verdict: "bad", aiPassed: 0 });
    say({ runId: "r3", verdict: "bad", aiPassed: null });
    // These say nothing about whether the run is good.
    say({ verdict: "note", aiPassed: 1 });
    say({ verdict: "worse", comparison: "cmp_1", aiPassed: 1 });
    say({ factoryId: "articles", runId: "a1", aiPassed: 0 });
    const films = yield* service.summary({ factoryId: "films" });
    expect(films.total).toBe(6);
    expect(films.judged.map(({ aiPass, humanPass }) => [aiPass, humanPass]).sort()).toEqual([[false, false], [true, false], [true, true]]);
    expect(yield* service.summary({})).toMatchObject({ total: 7 });
  }));

  it.effect("compares the judge with what each person last said of a run, and with what was sent back before it was done again", () => Effect.gen(function* () {
    const { service, say } = setup();
    const judged = (filter: AnnotationFilter = {}) => Effect.map(service.summary(filter), ({ judged }) => judged.map(({ humanPass }) => humanPass));
    say({ verdict: "rewind", review: "cut", aiPassed: 1 });
    say({ review: "cut", aiPassed: 1 });
    expect(yield* judged()).toEqual([false, true]);
    say({ verdict: "bad", aiPassed: 1 });
    say({ verdict: "note", aiPassed: 1 });
    say({ runId: "r2", aiPassed: 1 });
    say({ reviewer: "bob", aiPassed: 1 });
    expect(yield* judged({ runId: "r1", reviewer: "ann" })).toEqual([false, false]);
    expect(yield* judged()).toEqual([false, false, true, true]);
    say({ aiPassed: 1, createdAt: "2026-12-21T00:03:00.000Z" });
    expect(yield* judged({ runId: "r1", reviewer: "ann" })).toEqual([false, true]);
    expect(yield* judged({ verdict: "bad" })).toEqual([]);
  }));
});
