/** Workspaces over HTTP: runs are put in one when they are started, and every list and figure can be asked for one. */
import { Schema } from "effect";
import { expect, it } from "vitest";
import { articleWorker, boot, postJson, pushRun, readJson } from "./testing";

const Runs = Schema.Struct({
  runs: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, workspace_id: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  totalCount: Schema.Number,
});
const Count = Schema.Struct({ passed: Schema.Number, spentMillicents: Schema.Number });
const Flow = Schema.Struct({ started: Schema.Number, passed: Schema.Number });
const Waiting = Schema.Struct({ queued: Schema.Number, running: Schema.Number, waitingForPerson: Schema.Number });

/**
 * A control plane with runs of the workspaces `north` and `south` and of none. In each, one waits for a person at the
 * review "look". In north, one more has passed with a score and a cost, and a third has started two runs of its own.
 */
const setup = async () => {
  const { base } = await boot();
  const worker = articleWorker(base, "worker-1");
  await worker.register();
  const push = async (runId: string, workspaceId?: string) => expect((await pushRun(base, runId, workspaceId === undefined ? {} : { workspaceId })).status, runId).toBe(200);
  const opened: Array<readonly [string, Schema.Json]> = [];
  /** Has the worker take the next run up, which is `runId`, and says what it was told of it. */
  const take = async (runId: string) => {
    expect((await worker.claim())?.id).toBe(runId);
    opened.push([runId, await worker.call("open-run", runId, 1)]);
  };
  const show = async (runId: string, workspaceId?: string) => {
    await push(runId, workspaceId);
    await take(runId);
    expect(await worker.call("ask-wait", runId, 1, { wait: { kind: "review", name: "look" } })).toEqual({ state: "waiting" });
    await worker.call("leave-run", runId, 1, { because: { reason: "waiting", names: ["look"] } });
  };
  await show("north-shown", "north");
  await show("south-shown", "south");
  await show("free-shown");
  await push("north-done", "north");
  await take("north-done");
  expect(await worker.finish("north-done", 1, { score: 93, costMillicents: 900, providerId: "elevenlabs" })).toEqual({ status: "passed" });
  await push("north-parent", "north");
  await take("north-parent");
  const child = (name: string, more: object = {}) => worker.call("ask-wait", "north-parent", 1, { wait: { kind: "child", name, factoryId: "example-editorial", title: name, input: { name }, ...more } });
  const ids = async (query: string) => {
    const { runs, totalCount } = await readJson(fetch(`${base}/v1/runs?${query}`), Runs);
    expect(totalCount, query).toBe(runs.length);
    return runs.map(({ id }) => id).sort();
  };
  return { base, worker, child, ids, opened: new Map(opened) };
};

// @spec INV-DISPATCH-118
it("tells a worker the workspace of the run it carries out, and gives a run it starts the same one unless the start names another", async () => {
  const { base, child, ids, opened } = await setup();
  expect(opened.get("north-parent")).toMatchObject({ workspaceId: "north" });
  expect(opened.get("free-shown")).not.toHaveProperty("workspaceId");

  expect(await child("same")).toEqual({ state: "waiting" });
  expect(await child("elsewhere", { workspaceId: "south" })).toEqual({ state: "waiting" });
  // A name that cannot be one of a workspace starts nothing, and the step that asked is told why.
  const refused = await child("nowhere", { workspaceId: "two words" });
  expect(refused).toMatchObject({ state: "ready", outcome: { ok: false, error: { signature: "child_refused" } } });
  expect(JSON.stringify(refused)).toContain("cannot name a workspace");
  const titles = async (workspaceId: string) => (await readJson(fetch(`${base}/v1/runs?workspaceId=${workspaceId}`), Runs)).runs.map(({ title }) => title).sort();
  expect(await titles("north")).toEqual(["north-done", "north-parent", "north-shown", "same"]);
  expect(await titles("south")).toEqual(["elsewhere", "south-shown"]);
  expect(await ids("")).toHaveLength(7);
});

// @spec INV-DISPATCH-119
it("lists the runs and reviews of one workspace without those of another or of none, in every bucket", async () => {
  const { base, ids } = await setup();
  expect(await ids("workspaceId=north")).toEqual(["north-done", "north-parent", "north-shown"]);
  expect(await ids("workspaceId=north&bucket=human-approval")).toEqual(["north-shown"]);
  expect(await ids("workspaceId=north&bucket=unjudged")).toEqual(["north-done"]);
  expect(await ids("workspaceId=south&bucket=human-approval")).toEqual(["south-shown"]);
  expect(await ids("workspaceId=south&bucket=unjudged")).toEqual([]);
  expect(await ids("workspaceId=nobody")).toEqual([]);
  // An empty one asks for none, as an empty factory does.
  expect(await ids("workspaceId=")).toHaveLength(5);
  expect(await ids("bucket=human-approval")).toEqual(["free-shown", "north-shown", "south-shown"]);
  const listed = await readJson(fetch(`${base}/v1/runs?bucket=human-approval`), Runs);
  expect(Object.fromEntries(listed.runs.map(({ id, workspace_id: workspace }) => [id, workspace]))).toEqual({ "north-shown": "north", "south-shown": "south", "free-shown": null });

  const Approvals = Schema.Array(Schema.Struct({ run_id: Schema.String, workspace_id: Schema.optionalKey(Schema.NullOr(Schema.String)) }));
  const approvals = async (query = "") => (await readJson(fetch(`${base}/v1/approvals${query}`), Schema.Struct({ approvals: Approvals }))).approvals;
  expect(await approvals()).toEqual([{ run_id: "north-shown", workspace_id: "north" }, { run_id: "south-shown", workspace_id: "south" }, { run_id: "free-shown", workspace_id: null }]);
  expect(await approvals("?workspaceId=south")).toEqual([{ run_id: "south-shown", workspace_id: "south" }]);
  expect(await approvals("?workspaceId=nobody")).toEqual([]);

  const Reviews = Schema.Struct({ reviews: Schema.Array(Schema.Struct({ runId: Schema.String, workspaceId: Schema.optionalKey(Schema.NullOr(Schema.String)) })) });
  const reviews = async (query = "") => (await readJson(fetch(`${base}/v1/reviews${query}`), Reviews)).reviews;
  expect(await reviews("?workspaceId=north")).toEqual([{ runId: "north-shown", workspaceId: "north" }]);
  expect(await reviews("?workspaceId=north&factoryId=another")).toEqual([]);
  expect(await reviews()).toHaveLength(3);

  // What a reviewer opens says whose it is, and a run of none says nothing.
  const Subject = Schema.Struct({ run: Schema.Struct({ id: Schema.String, workspaceId: Schema.optionalKey(Schema.String) }) });
  expect((await readJson(fetch(`${base}/v1/runs/north-shown/review`), Subject)).run).toEqual({ id: "north-shown", workspaceId: "north" });
  expect((await readJson(fetch(`${base}/v1/runs/free-shown/review`), Subject)).run).toEqual({ id: "free-shown" });
  const Hierarchy = Schema.Struct({ run: Runs.fields.runs.value, pendingApprovals: Approvals });
  expect(await readJson(fetch(`${base}/v1/runs/south-shown/hierarchy`), Hierarchy)).toEqual({ run: { id: "south-shown", title: "south-shown", workspace_id: "south" }, pendingApprovals: [{ run_id: "south-shown", workspace_id: "south" }] });
});

// @spec INV-DISPATCH-119
it("counts and adds up for one workspace only what its runs did, and says which workspaces there are", async () => {
  const { base } = await setup();
  const counts = async (query = "") => (await readJson(fetch(`${base}/v1/analytics${query}`), Schema.Struct({ bucketCounts: Schema.Record(Schema.String, Schema.Number) }))).bucketCounts;
  expect(await counts("?workspaceId=north")).toMatchObject({ all: 3, "human-approval": 1, unjudged: 1, "in-flight": 1 });
  expect(await counts("?workspaceId=south")).toMatchObject({ all: 1, "human-approval": 1, unjudged: 0 });
  expect(await counts("?workspaceId=nobody")).toMatchObject({ all: 0, "human-approval": 0 });
  expect(await counts()).toMatchObject({ all: 5, "human-approval": 3 });

  const today = new Date().toISOString().slice(0, 10);
  const outcomes = async (workspace = "") => (await readJson(fetch(`${base}/v1/analytics/outcomes?to=${today}&timeZone=UTC${workspace}`), Schema.Struct({ range: Count }))).range;
  expect(await outcomes("&workspaceId=north")).toEqual({ passed: 1, spentMillicents: 900 });
  expect(await outcomes("&workspaceId=south")).toEqual({ passed: 0, spentMillicents: 0 });
  expect(await outcomes()).toEqual({ passed: 1, spentMillicents: 900 });

  const Throughput = Schema.Struct({ all: Schema.Struct({ range: Flow, now: Waiting }) });
  const flow = async (workspace = "") => (await readJson(fetch(`${base}/v1/analytics/throughput?to=${today}&timeZone=UTC${workspace}`), Throughput)).all;
  expect(await flow("&workspaceId=north")).toEqual({ range: { started: 3, passed: 1 }, now: { queued: 0, running: 1, waitingForPerson: 1 } });
  expect(await flow("&workspaceId=south")).toEqual({ range: { started: 1, passed: 0 }, now: { queued: 0, running: 0, waitingForPerson: 1 } });
  expect(await flow("&workspaceId=nobody")).toEqual({ range: { started: 0, passed: 0 }, now: { queued: 0, running: 0, waitingForPerson: 0 } });
  expect((await flow()).range).toEqual({ started: 5, passed: 1 });

  const Economics = Schema.Struct({ runs: Schema.Struct({ good: Schema.Number }), spentMillicents: Schema.Number });
  const economics = (query = "") => readJson(fetch(`${base}/v1/factories/example-editorial/economics${query}`), Economics);
  expect(await economics("?workspaceId=north")).toEqual({ runs: { good: 1 }, spentMillicents: 900 });
  expect(await economics("?workspaceId=south")).toEqual({ runs: { good: 0 }, spentMillicents: 0 });
  expect(await economics()).toEqual({ runs: { good: 1 }, spentMillicents: 900 });

  const Workspaces = Schema.Struct({
    workspaces: Schema.Array(Schema.Struct({ workspaceId: Schema.String, runs: Schema.Number, open: Schema.Number, waitingForPerson: Schema.Number, unjudged: Schema.Number })),
    totalCount: Schema.Number,
    runsWithoutWorkspace: Schema.Number,
  });
  expect(await readJson(fetch(`${base}/v1/workspaces`), Workspaces)).toEqual({
    workspaces: [
      { workspaceId: "north", runs: 3, open: 2, waitingForPerson: 1, unjudged: 1 },
      { workspaceId: "south", runs: 1, open: 1, waitingForPerson: 1, unjudged: 0 },
    ],
    totalCount: 2,
    runsWithoutWorkspace: 1,
  });
  expect((await readJson(fetch(`${base}/v1/workspaces?limit=1`), Workspaces)).workspaces).toHaveLength(1);
});

// @spec INV-DISPATCH-119
it("takes the workspace that is asked for as it is written, so that blanks ask for no run of another workspace or of none", async () => {
  const { base, ids } = await setup();
  const today = new Date().toISOString().slice(0, 10);
  const Approvals = Schema.Struct({ approvals: Schema.Array(Schema.Struct({ run_id: Schema.String })) });
  const Reviews = Schema.Struct({ reviews: Schema.Array(Schema.Struct({ runId: Schema.String })) });
  const Counts = Schema.Struct({ bucketCounts: Schema.Record(Schema.String, Schema.Number) });
  const Throughput = Schema.Struct({ all: Schema.Struct({ range: Flow, now: Waiting }) });
  const Economics = Schema.Struct({ runs: Schema.Struct({ good: Schema.Number }), spentMillicents: Schema.Number });
  // A blank, a tab and a line end alone, and the name of a workspace with one before or after it.
  for (const written of ["%20", "%09", "%0A", "%20%20", "%20north", "north%20", "north%0A", "%09north%09"]) {
    const asked = `workspaceId=${written}`;
    expect(await ids(asked), asked).toEqual([]);
    expect(await ids(`${asked}&bucket=human-approval`), asked).toEqual([]);
    expect((await readJson(fetch(`${base}/v1/approvals?${asked}`), Approvals)).approvals, asked).toEqual([]);
    expect((await readJson(fetch(`${base}/v1/reviews?${asked}`), Reviews)).reviews, asked).toEqual([]);
    expect((await readJson(fetch(`${base}/v1/analytics?${asked}`), Counts)).bucketCounts, asked).toMatchObject({ all: 0, "human-approval": 0, unjudged: 0 });
    expect((await readJson(fetch(`${base}/v1/analytics/outcomes?to=${today}&timeZone=UTC&${asked}`), Schema.Struct({ range: Count }))).range, asked).toEqual({ passed: 0, spentMillicents: 0 });
    expect((await readJson(fetch(`${base}/v1/analytics/throughput?to=${today}&timeZone=UTC&${asked}`), Throughput)).all, asked).toEqual({ range: { started: 0, passed: 0 }, now: { queued: 0, running: 0, waitingForPerson: 0 } });
    expect(await readJson(fetch(`${base}/v1/factories/example-editorial/economics?${asked}`), Economics), asked).toEqual({ runs: { good: 0 }, spentMillicents: 0 });
  }
  // Only a value of nothing at all asks for no workspace, and one in other letters is another workspace.
  expect(await ids("workspaceId=")).toHaveLength(5);
  expect(await ids("workspaceId=NORTH")).toEqual([]);
  expect(await ids("workspaceId=*")).toEqual([]);
});

// @spec INV-DISPATCH-118
it("puts the runs of a file, a schedule and a push in the workspace that is named, and refuses a name that cannot be one", async () => {
  const { base } = await boot();
  const workspacesOf = async (ids: ReadonlyArray<string>) => {
    const { runs } = await readJson(fetch(`${base}/v1/runs?limit=50`), Runs);
    return ids.map((id) => runs.find((run) => run.id === id)?.workspace_id);
  };
  const Enqueued = Schema.Struct({ enqueued: Schema.Array(Schema.String) });
  const csv = await readJson(fetch(`${base}/v1/queues/default/push-csv?factoryId=example-editorial&workspaceId=south`, { method: "POST", body: "title\nTides\nMoons\n" }), Enqueued);
  expect(await workspacesOf(csv.enqueued)).toEqual(["south", "south"]);

  const Schedule = Schema.Struct({ schedule: Schema.Struct({ id: Schema.String, workspace_id: Schema.NullOr(Schema.String) }) });
  const { schedule } = await readJson(postJson(`${base}/v1/schedules`, { name: "Nightly", factoryId: "example-editorial", cronExpr: "0 3 * * *", workspaceId: "north" }), Schedule);
  expect(schedule.workspace_id).toBe("north");
  const fired = await readJson(postJson(`${base}/v1/schedules/${schedule.id}/trigger`, {}), Schema.Struct({ createdRunIds: Schema.Array(Schema.String) }));
  expect(await workspacesOf(fired.createdRunIds)).toEqual(["north"]);

  for (const workspaceId of ["two words", "", "a/b", "x".repeat(129)]) {
    expect((await pushRun(base, "refused", { workspaceId })).status, workspaceId).toBe(400);
    expect((await postJson(`${base}/v1/schedules`, { name: "Bad", factoryId: "example-editorial", cronExpr: "0 3 * * *", workspaceId })).status, workspaceId).toBe(400);
  }
  const refused = await fetch(`${base}/v1/queues/default/push-csv?factoryId=example-editorial&workspaceId=two%20words`, { method: "POST", body: "title\nStars\n" });
  expect(refused.status).toBe(400);
  expect((await readJson(fetch(`${base}/v1/runs?limit=50`), Runs)).totalCount).toBe(3);
});
