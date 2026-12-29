import { describe, expect, it } from "vitest";
import { plansOf } from "@factorify/testing/testing";
import { computeTopicHash } from "./control-plane-runs";
import { findRunInput, inputFinder, topicFinder } from "./run-inputs";
import { RUN_STATUSES, UNSUCCESSFUL_RUN_STATUSES } from "./run-status";
import { insertRuns, openDurableWorkflowDb, type RunRow } from "./testing";

const setup = (...rows: ReadonlyArray<RunRow>) => {
  const { db, raw } = openDurableWorkflowDb();
  const add = (...more: ReadonlyArray<RunRow>) => insertRuns(db, ...more);
  add(...rows);
  return { db, raw, add };
};

const topicRun = (title: string, payload: string, row: RunRow = {}): RunRow => {
  const topicHash = computeTopicHash("f1", title, payload);
  return { title, input_sha256: topicHash, manifest_json: JSON.stringify({ topicHash }), ...row };
};

describe("the run that holds an input", () => {
  const input = { inputSha256: "h1", topicHash: "t1" };

  // @spec INV-DISPATCH-022
  it("says what a run id stands for", () => {
    const { db } = setup({ id: "r1", input_sha256: "h1", arm_id: "a1" });
    expect(findRunInput(db, "r1")).toEqual({ factory_id: "f1", input_sha256: "h1", arm_id: "a1", workspace_id: null });
    expect(findRunInput(db, "nobody")).toBeUndefined();
  });

  it("is the first of the factory with the same hash, of any arm or of the one that is asked for", () => {
    const { db } = setup({ id: "other", factory_id: "f2", input_sha256: "h1" }, { id: "z-first", input_sha256: "h1", arm_id: "a1" }, { id: "a-second", input_sha256: "h1", arm_id: "a2" });
    const find = (armId: string | null) => inputFinder(db, { factoryId: "f1", armId })(input);
    expect([find(null), find("a1"), find("a2"), find("a3")]).toEqual(["z-first", "z-first", "a-second", undefined]);
    expect(inputFinder(db, { factoryId: "f3", armId: null })(input)).toBeUndefined();
  });

  // @spec INV-DISPATCH-119
  it("is one of the workspace that is asked for, or of none when none is: the same input may be run once in each", () => {
    const { db } = setup({ id: "of-none", input_sha256: "h1" }, { id: "of-north", input_sha256: "h1", workspace_id: "north" });
    const find = (workspaceId?: string | null) => inputFinder(db, { factoryId: "f1", armId: null, workspaceId })(input);
    expect([find(), find(null), find("north"), find("south")]).toEqual(["of-none", "of-none", "of-north", undefined]);
    expect(findRunInput(db, "of-north")?.workspace_id).toBe("north");
  });

  it("may be one that a topic proposal created, and no other run with that hash", () => {
    const { db, add } = setup({ id: "pushed", input_sha256: "t1" }, { id: "elsewhere", input_sha256: "t1", manifest_json: '{"topicHash":"t2"}' });
    const find = inputFinder(db, { factoryId: "f1", armId: null });
    expect(find(input)).toBeUndefined();
    add({ id: "proposed", input_sha256: "t1", manifest_json: '{"topicHash":"t1"}' });
    expect(find(input)).toBe("proposed");
  });

  // @spec INV-DISPATCH-026
  it("is none that ended without a result", () => {
    for (const status of RUN_STATUSES) {
      const { db } = setup({ id: "r1", input_sha256: "h1", status });
      const holds = !UNSUCCESSFUL_RUN_STATUSES.some((ended) => ended === status);
      expect(inputFinder(db, { factoryId: "f1", armId: null })(input), status).toBe(holds ? "r1" : undefined);
    }
  });

  it("is looked up by its hash, with one statement for a whole batch", () => {
    const { db, raw } = setup();
    const plans = plansOf(raw, () => {
      const find = inputFinder(db, { factoryId: "f1", armId: null });
      for (const inputSha256 of ["h1", "h2", "h3"]) find({ ...input, inputSha256 });
    });
    expect(plans).toEqual(["SEARCH factory_runs USING INDEX idx_runs_input_sha (factory_id=? AND input_sha256=?)"]);
  });
});

describe("the run that a topic repeats", () => {
  const topic = (title: string, payload = '{"a":2}') => ({ title, topicHash: computeTopicHash("f1", title, payload) });

  it("has the same hash, whatever became of it, before one that only has the same title", () => {
    const { db } = setup({ id: "titled", title: "Why Rivers" }, topicRun("Why Rivers", '{"a":2}', { id: "hashed", status: "failed" }));
    expect(topicFinder(db, "f1")(topic("why rivers "))).toBe("hashed");
    expect(topicFinder(db, "f1")(topic("why rivers", "{}"))).toBe("titled");
    expect(topicFinder(db, "f2")(topic("why rivers"))).toBeUndefined();
  });

  it("has the same title by the rule of the code, with letters and spaces that SQLite does not know", () => {
    const { db } = setup({ id: "r1", title: "École de Paris" }, { id: "r2", title: "\tTabbed\n" }, { id: "r3", title: "100% a_b" });
    const find = topicFinder(db, "f1");
    expect(["école de paris", "ÉCOLE DE PARIS ", "tabbed", "100% A_B", "100x axb", ""].map((title) => find(topic(title)))).toEqual(["r1", "r1", "r2", "r3", undefined, undefined]);
  });

  it("is the first created of several with one title", () => {
    const [created_at, later] = ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"];
    const { db } = setup({ id: "r3", title: "T", created_at: later }, { id: "r2", title: "t", created_at }, { id: "r1", title: "T ", created_at });
    expect(topicFinder(db, "f1")(topic("T"))).toBe("r1");
  });

  // @spec INV-DISPATCH-119
  it("is one of the workspace that is asked for, or of none when none is", () => {
    const { db } = setup({ id: "of-none", title: "Why Rivers" }, topicRun("Why Rivers", "{}", { id: "of-north", workspace_id: "north" }));
    expect([topicFinder(db, "f1"), topicFinder(db, "f1", null), topicFinder(db, "f1", "north"), topicFinder(db, "f1", "south")].map((find) => find(topic("why rivers", "{}")))).toEqual(["of-none", "of-none", "of-north", undefined]);
  });

  it("reads the titles once for a whole batch, and each hash from the index", () => {
    const { db, raw } = setup();
    const plans = plansOf(raw, () => {
      const find = topicFinder(db, "f1");
      for (const title of ["A", "B", "C"]) find(topic(title));
    });
    expect([...plans].sort()).toEqual([
      "SEARCH factory_runs USING INDEX idx_runs_fac_keyset (factory_id=?)",
      "SEARCH factory_runs USING INDEX idx_runs_input_sha (factory_id=? AND input_sha256=?)",
    ]);
  });
});
