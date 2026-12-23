import { ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import type { PublishedRef } from "@factorify/sdk/protocol";
import { must, openTestDb } from "@factorify/testing/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { findExternalRef, listExternalRefs, recordExternalRef, recordExternalRefs, supersedeExternalRefs } from "./run-external-refs";
import { runExternalRefs } from "./schema";

const ARTICLE = { system: "cms", kind: "article", externalId: "ext-1", url: "https://example.test/ext-1", publishedAt: "2026-06-01T10:00:00.000Z" };
const ITEM = { system: "feed", kind: "item", externalId: "ext-2", publishedAt: "2026-06-01T11:00:00.000Z" };
const LATER = "2026-06-02T00:00:00.000Z";

let db: ControlPlaneSqlite;
beforeEach(() => {
  db = openTestDb(runExternalRefs).db;
});

const by = (runId: string, stepName?: string) => ({ runId, factoryId: "fac-a", stepName, at: LATER });
const record = (ref: PublishedRef, maker = by("run-1", "post")) => {
  const recorded = recordExternalRef(db, ref, maker);
  if (recorded instanceof ControlPlaneError) throw recorded;
  return recorded;
};
const list = (filter: Partial<Parameters<typeof listExternalRefs>[1]> = {}) => listExternalRefs(db, { limit: 10, ...filter });
const idsOf = (refs: ReadonlyArray<{ readonly external_id: string }>) => refs.map(({ external_id }) => external_id);
const standing = () => idsOf(list().filter(({ superseded_at }) => superseded_at === null)).sort();

describe("what a run made in another system", () => {
  // @spec INV-WF-065
  it("belongs to one run, which may have many, and is recorded once", () => {
    const { ref, created } = record(ARTICLE);
    expect(created).toBe(true);
    expect(ref).toEqual({
      id: ref.id,
      run_id: "run-1",
      factory_id: "fac-a",
      step_name: "post",
      system: "cms",
      kind: "article",
      external_id: "ext-1",
      url: "https://example.test/ext-1",
      published_at: "2026-06-01T10:00:00.000Z",
      superseded_at: null,
      created_at: LATER,
    });
    expect(findExternalRef(db, ARTICLE)).toEqual(ref);
    expect(record(ITEM).created).toBe(true);

    expect(record({ ...ARTICLE, url: "https://example.test/moved", publishedAt: LATER })).toEqual({ ref, created: false });
    expect(recordExternalRef(db, ARTICLE, by("run-2"))).toMatchObject({ code: "conflict", message: 'External ref cms/article/ext-1 already belongs to run "run-1"' });
    expect(list()).toHaveLength(2);
  });

  // @spec INV-WF-066
  it("is all kept of a step, or none of it when another run has some", () => {
    record(ARTICLE);
    expect(recordExternalRefs(db, [ITEM, ARTICLE], by("run-2", "post"))).toMatchObject({ code: "conflict", message: 'External ref cms/article/ext-1 already belongs to run "run-1"' });
    expect(findExternalRef(db, ITEM)).toBeUndefined();
    // Named twice by one step, it is one thing.
    expect(recordExternalRefs(db, [ARTICLE, ITEM, ITEM], by("run-1", "post"))).toMatchObject([{ external_id: "ext-2" }]);
  });

  // @spec INV-WF-068
  it("is set aside with the step that made it, and without one when finished work is replaced", () => {
    record(ARTICLE);
    record(ITEM, by("run-1", "tell"));
    record({ ...ITEM, externalId: "by-hand" }, by("run-1"));
    record({ ...ITEM, externalId: "of-another" }, by("run-2", "post"));

    supersedeExternalRefs(db, { runId: "run-1", stepNames: ["tell"], replacedWork: false, at: LATER });
    expect(standing()).toEqual(["by-hand", "ext-1", "of-another"]);
    supersedeExternalRefs(db, { runId: "run-1", stepNames: ["post", "tell"], replacedWork: true, at: "2026-06-03T00:00:00.000Z" });
    expect(standing()).toEqual(["of-another"]);
    expect(findExternalRef(db, ITEM)?.superseded_at).toBe(LATER);
    expect(findExternalRef(db, ARTICLE)?.superseded_at).toBe("2026-06-03T00:00:00.000Z");
  });

  // @spec INV-WF-068
  it("goes by the step that made it, also when a person had recorded it before that step could", () => {
    const { ref } = record(ARTICLE, by("run-1"));
    expect(record(ARTICLE, by("run-1"))).toEqual({ ref, created: false });
    expect(record(ARTICLE)).toEqual({ ref: { ...ref, step_name: "post" }, created: false });
    expect(record(ARTICLE, by("run-1", "tell")).ref.step_name).toBe("post");
    supersedeExternalRefs(db, { runId: "run-1", stepNames: ["tell"], replacedWork: true, at: LATER });
    expect(standing()).toEqual(["ext-1"]);
  });

  // @spec INV-WF-068
  it("stands again when the new work of the run has made it once more, and stays that run's meanwhile", () => {
    const { ref } = record(ARTICLE);
    supersedeExternalRefs(db, { runId: "run-1", stepNames: ["post"], replacedWork: true, at: LATER });
    expect(recordExternalRef(db, ARTICLE, by("run-2"))).toMatchObject({ code: "conflict" });

    const again = record({ system: "cms", kind: "article", externalId: "ext-1", publishedAt: "2026-06-04T00:00:00.000Z" }, by("run-1", "post#2"));
    expect(again).toEqual({ ref: { ...ref, step_name: "post#2", url: null, published_at: "2026-06-04T00:00:00.000Z" }, created: true });
    expect(findExternalRef(db, ARTICLE)).toEqual(again.ref);
    expect(record(ARTICLE).created).toBe(false);
  });

  it("is listed with what was published last first, a page at a time, by run, factory, system and time", () => {
    record(ARTICLE);
    record(ITEM, by("run-2"));
    for (const externalId of ["same-1", "same-2", "same-3"]) record({ ...ITEM, externalId, publishedAt: LATER });
    expect(idsOf(list()).slice(3)).toEqual(["ext-2", "ext-1"]);
    expect(idsOf(list({ runId: "run-2" }))).toEqual(["ext-2"]);
    expect(idsOf(list({ system: "cms", factoryId: "fac-a" }))).toEqual(["ext-1"]);
    expect(list({ factoryId: "fac-b" })).toEqual([]);
    expect(idsOf(list({ publishedAfter: "2026-06-01T11:00:00.000Z", publishedBefore: "2026-06-01T23:00:00.000Z" }))).toEqual(["ext-2"]);
    expect(idsOf(list({ publishedBefore: "2026-06-01T10:00:00.000Z" }))).toEqual(["ext-1"]);

    const all = list();
    const [, last] = list({ limit: 2 });
    expect(list({ limit: 2 })).toEqual(all.slice(0, 3));
    const { published_at: publishedAt, id } = must(last, "the last of the first page");
    expect(list({ limit: 2, after: { publishedAt, id } })).toEqual(all.slice(2));
  });
});
