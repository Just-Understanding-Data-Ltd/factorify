import { describe, expect, it } from "vitest";
import { openTestDb } from "@factorify/testing/testing";
import { findExternalRef, listExternalRefs, recordExternalRef, supersedeRefsForSteps } from "./run-external-refs";
import { runExternalRefs } from "./schema";

describe("run external refs domain", () => {
  const open = () => openTestDb(runExternalRefs);

  // @spec INV-WF-065
  it("records unique (system, kind, externalId) refs, allows many per run, dedupes same run, and conflicts across runs", () => {
    const { db, raw } = open();
    const first = recordExternalRef(db, {
      runId: "run-1",
      factoryId: "fac-a",
      stepName: "post",
      system: "cms",
      kind: "article",
      externalId: "ext-1",
      url: "https://example.test/articles/ext-1",
      publishedAt: "2026-06-01T10:00:00.000Z",
      at: "2026-06-01T10:00:01.000Z",
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.created).toBe(true);
      expect(first.ref.superseded_at).toBeNull();
    }

    // Second distinct ref on the same run succeeds.
    const second = recordExternalRef(db, {
      runId: "run-1",
      factoryId: "fac-a",
      stepName: "post",
      system: "feed",
      kind: "item",
      externalId: "ext-2",
      publishedAt: "2026-06-01T11:00:00.000Z",
      at: "2026-06-01T11:00:01.000Z",
    });
    expect(second.ok).toBe(true);

    // Repeating the same ref for the same run changes nothing.
    const repeat = recordExternalRef(db, {
      runId: "run-1",
      factoryId: "fac-a",
      stepName: "post",
      system: "cms",
      kind: "article",
      externalId: "ext-1",
      url: "https://example.test/changed-ignored",
      publishedAt: "2026-06-02T00:00:00.000Z",
      at: "2026-06-02T00:00:01.000Z",
    });
    expect(repeat.ok).toBe(true);
    if (repeat.ok) {
      expect(repeat.created).toBe(false);
      expect(repeat.ref.url).toBe("https://example.test/articles/ext-1");
      expect(repeat.ref.published_at).toBe("2026-06-01T10:00:00.000Z");
    }

    // Same ref for another run is a conflict naming the first run.
    const conflict = recordExternalRef(db, {
      runId: "run-2",
      factoryId: "fac-a",
      system: "cms",
      kind: "article",
      externalId: "ext-1",
      publishedAt: "2026-06-01T12:00:00.000Z",
      at: "2026-06-01T12:00:01.000Z",
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe("conflict");
      expect(conflict.message).toContain("run-1");
    }

    expect(findExternalRef(db, { system: "cms", kind: "article", externalId: "ext-1" })?.run_id).toBe("run-1");
    expect(listExternalRefs(db, { runId: "run-1" })).toHaveLength(2);
    expect(listExternalRefs(db, { system: "cms" }).map((r) => r.external_id)).toEqual(["ext-1"]);
    expect(listExternalRefs(db, { publishedAfter: "2026-06-01T10:30:00.000Z" }).map((r) => r.external_id)).toEqual(["ext-2"]);
    expect(listExternalRefs(db, { publishedBefore: "2026-06-01T10:30:00.000Z" }).map((r) => r.external_id)).toEqual(["ext-1"]);

    // Superseding step refs marks them superseded while keeping the rows.
    const supersededCount = supersedeRefsForSteps(db, {
      runId: "run-1",
      stepNames: ["post"],
      replacedWork: true,
      at: "2026-06-01T15:00:00.000Z",
    });
    expect(supersededCount).toBe(2);
    expect(findExternalRef(db, { system: "cms", kind: "article", externalId: "ext-1" })?.superseded_at).toBe("2026-06-01T15:00:00.000Z");
    raw.close();
  });
});
