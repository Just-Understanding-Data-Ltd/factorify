/**
 * A database from before review attachments, workspaces, their budgets and the outbound webhooks, taken up by the
 * control plane of today: what it held goes on as it was, and all four work on it at once. The parts of the upgrade
 * are tested one by one beside `runMigrations`. Here a control plane is stopped, and started again on such a database.
 */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { tempDir } from "@factorify/testing/testing";
import { Schema } from "effect";
import { expect, it, vi } from "vitest";
import { articleWorker, boot, postJson, pushRun, readJson, receiver } from "./testing";

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

/** What takes a database of today back to how it was at version 5: without the columns, indexes and tables that came since. */
const AS_IT_WAS = `
  DROP INDEX idx_runs_workspace; DROP INDEX idx_runs_workspace_status; DROP INDEX idx_spend_workspace;
  ALTER TABLE factory_runs DROP COLUMN workspace_id;
  ALTER TABLE workflow_schedules DROP COLUMN workspace_id;
  ALTER TABLE webhook_triggers DROP COLUMN workspace_id;
  ALTER TABLE spend_entries DROP COLUMN workspace_id;
  ALTER TABLE annotations DROP COLUMN attachments_json;
  DROP TABLE outbound_webhook_deliveries; DROP TABLE outbound_webhook_cursor; DROP TABLE outbound_webhooks; DROP TABLE workspace_budgets;
  PRAGMA user_version = 5`;

const Runs = Schema.Struct({ runs: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String, workspace_id: Schema.NullOr(Schema.String) })), totalCount: Schema.Number });
const Uploaded = Schema.Struct({ attachment: Schema.Struct({ artifactId: Schema.String, filename: Schema.String, mediaUrl: Schema.String }) });
const Step = Schema.Struct({ next: Schema.String, spendLimit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ cap: Schema.String, millicents: Schema.Number }))) });
const Body = Schema.Struct({ type: Schema.String, data: Schema.Record(Schema.String, Schema.Json) });
const json = (body: object) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// @spec INV-DISPATCH-123
it("takes up a database from before attachments, workspaces, budgets and outbound webhooks, and has all four work on what it held", async () => {
  const dir = tempDir();
  const old = await boot({ dir });
  const before = articleWorker(old.base, "worker-1");
  await before.register();
  // What such a control plane left: a run that waits for a person, with a note and what its step cost, one that passed, and a schedule.
  for (const runId of ["old-held", "old-done"]) expect((await pushRun(old.base, runId)).status).toBe(200);
  expect((await before.claim())?.id).toBe("old-held");
  await before.call("open-run", "old-held", 1);
  await before.call("start-step", "old-held", 1, { name: "draft", kind: "step" });
  await before.call("finish-step", "old-held", 1, { name: "draft", kind: "step", outcome: { ok: true, value: "The draft" }, durationMs: 5, costMillicents: 40_000, providerId: "elevenlabs" });
  expect(await before.call("ask-wait", "old-held", 1, { wait: { kind: "review", name: "look", rewindTo: "draft" } })).toEqual({ state: "waiting" });
  await before.call("leave-run", "old-held", 1, { because: { reason: "waiting", names: ["look"] } });
  expect((await postJson(`${old.base}/v1/annotations`, { runId: "old-held", factoryId: "example-editorial", verdict: "note", reviewer: "ann", note: "Seen" })).status).toBe(201);
  expect((await before.claim())?.id).toBe("old-done");
  await before.call("open-run", "old-done", 1);
  expect(await before.finish("old-done", 1, { costMillicents: 2_500, providerId: "elevenlabs" })).toEqual({ status: "passed" });
  const { schedule } = await readJson(postJson(`${old.base}/v1/schedules`, { name: "Nightly", factoryId: "example-editorial", cronExpr: "0 3 * * *" }), Schema.Struct({ schedule: Schema.Struct({ id: Schema.String }) }));
  old.srv.db.raw.exec(AS_IT_WAS);
  await old.close();

  const { base, srv, close } = await boot({ dir, webhookPrivateAddresses: true });
  expect(srv.db.raw.prepare("PRAGMA user_version").get()).not.toEqual({ user_version: 5 });
  const hooks = `${base}/v1/outbound-webhooks`;
  const runsOf = async (query = "") => (await readJson(fetch(`${base}/v1/runs${query}`), Runs)).runs.map(({ id, status, workspace_id: workspace }) => [id, status, workspace]).sort();

  // Its runs belong to no workspace, and no list or figure of a workspace has them.
  expect(await runsOf()).toEqual([["old-done", "passed", null], ["old-held", "waiting-human-review", null]]);
  expect(await runsOf("?workspaceId=north")).toEqual([]);
  expect(await readJson(fetch(`${base}/v1/workspaces`), cp.runTelemetry.listWorkspaces.output)).toMatchObject({ workspaces: [], runsWithoutWorkspace: 2 });
  expect(await readJson(fetch(`${base}/v1/workspace-budgets`), cp.workspaceBudgets.listWorkspaceBudgets.output)).toEqual({ budgets: [], totalCount: 0 });
  expect((await readJson(fetch(hooks), cp.outboundWebhooks.listOutboundWebhooks.output)).webhooks).toEqual([]);

  // The review that waited still waits, with what was said of the run before there were pictures.
  const reviews = await readJson(fetch(`${base}/v1/reviews`), cp.runs.listWaitingReviews.output);
  expect(reviews.reviews.map(({ runId, workspaceId }) => [runId, workspaceId ?? null])).toEqual([["old-held", null]]);
  expect((await readJson(fetch(`${base}/v1/reviews?workspaceId=north`), cp.runs.listWaitingReviews.output)).reviews).toEqual([]);
  const subject = await readJson(fetch(`${base}/v1/runs/old-held/review`), cp.runs.reviewRun.output);
  expect(subject).toMatchObject({ run: { id: "old-held" }, review: { name: "look" }, annotations: [{ verdict: "note", note: "Seen", attachments: [] }] });
  expect(subject.run).not.toHaveProperty("workspaceId");

  // Two receivers from now on: one of every run, one of north's. And north gets a budget.
  const told = async (name: string, workspaceId: string) => {
    const { got, url } = await receiver();
    expect((await postJson(hooks, { name, url, events: ["run.completed", "run.failed"], workspaceId })).status, name).toBe(201);
    return () => got.map(({ body }) => Schema.decodeUnknownSync(Schema.fromJsonString(Body))(body)).map(({ type, data }) => `${type} ${String(data["runId"])}`);
  };
  const every = await told("Every", "*");
  const north = await told("North", "north");
  expect((await fetch(`${base}/v1/workspaces/north/budget`, { method: "PUT", ...json({ monthlyUsdCap: 0.5 }) })).status).toBe(200);

  // The old review is answered with a picture, and the run goes on and ends.
  const { attachment } = await readJson(fetch(`${base}/v1/runs/old-held/attachments?filename=hands.png`, { method: "POST", headers: { "Content-Type": "image/png" }, body: PNG_1X1 }), Uploaded);
  const answered = await postJson(`${base}/v1/approvals/${subject.review?.approvalId ?? ""}/resolve`, { decision: "approved", reviewer: "ann", attachments: [{ artifactId: attachment.artifactId, name: "x", mimeType: "image/png", url: "x", bytes: 1, sha256: "x" }] });
  expect(answered.status).toBe(200);
  const Said = Schema.Struct({ annotations: Schema.Array(Schema.Struct({ verdict: Schema.String, attachments: Schema.Array(Schema.Struct({ artifactId: Schema.String, url: Schema.String })) })) });
  const { annotations } = await readJson(fetch(`${base}/v1/annotations?runId=old-held`), Said);
  expect(annotations.map(({ verdict, attachments }) => [verdict, attachments]).sort()).toEqual([["good", [{ artifactId: attachment.artifactId, url: attachment.mediaUrl }]], ["note", []]]);
  const worker = articleWorker(base, "worker-1");
  await worker.register();
  const again = await worker.claim();
  expect(again?.id).toBe("old-held");
  await worker.call("open-run", "old-held", again?.attempts ?? 0);
  expect(await worker.finish("old-held", again?.attempts ?? 0)).toEqual({ status: "passed" });

  // What the database had spent before was for no workspace, so north begins its month with nothing spent.
  const usage = () => readJson(fetch(`${base}/v1/workspaces/north/usage`), cp.workspaceBudgets.getWorkspaceUsage.output);
  expect(await usage()).toMatchObject({ spentUsd: 0, remainingUsd: 0.5, exhausted: false });
  const untilNextMonth = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1) - Date.now();
  if (untilNextMonth < 20_000) await new Promise((resolve) => setTimeout(resolve, untilNextMonth + 100));
  expect((await pushRun(base, "new-north", { workspaceId: "north" })).status).toBe(200);
  expect((await worker.claim())?.id).toBe("new-north");
  await worker.call("open-run", "new-north", 1);
  expect(Schema.decodeUnknownSync(Step)(await worker.call("start-step", "new-north", 1, { name: "draft", kind: "step" }))).toMatchObject({ next: "run", spendLimit: { cap: "workspace-month", millicents: 50_000 } });
  await worker.call("finish-step", "new-north", 1, { name: "draft", kind: "step", outcome: { ok: true, value: "The draft" }, durationMs: 5, costMillicents: 60_000, providerId: "elevenlabs" });
  expect(await worker.call("finish-run", "new-north", 1, { outcome: { ok: true, value: null } })).toEqual({ status: "passed" });
  expect(await usage()).toMatchObject({ spentUsd: 0.6, remainingUsd: 0, exhausted: true });
  expect((await pushRun(base, "more-north", { workspaceId: "north" })).status).toBe(402);

  // The schedule from before starts its runs for no workspace, as it always did, whatever north has spent.
  const fired = await readJson(postJson(`${base}/v1/schedules/${schedule.id}/trigger`, {}), Schema.Struct({ createdRunIds: Schema.Array(Schema.String) }));
  expect(fired.createdRunIds).toHaveLength(1);
  expect(await runsOf("?workspaceId=north")).toEqual([["new-north", "passed", "north"]]);
  expect((await runsOf()).filter(([, , workspace]) => workspace === null)).toHaveLength(3);

  // The receivers hear of what ended since they were made, each of its own, and nothing of what the old database held.
  await vi.waitFor(() => expect([every(), north()]).toEqual([["run.completed old-held", "run.completed new-north"], ["run.completed new-north"]]), { timeout: 20_000, interval: 50 });

  // Stopped and started once more, it is the same: the upgrade is done once.
  await close();
  const once = await boot({ dir, webhookPrivateAddresses: true });
  expect((await readJson(fetch(`${once.base}/v1/outbound-webhooks`), cp.outboundWebhooks.listOutboundWebhooks.output)).webhooks.map(({ name, workspaceId, lastStatus }) => [name, workspaceId, lastStatus]).sort()).toEqual([
    ["Every", "*", "delivered"],
    ["North", "north", "delivered"],
  ]);
  expect(await readJson(fetch(`${once.base}/v1/workspaces/north/usage`), cp.workspaceBudgets.getWorkspaceUsage.output)).toMatchObject({ spentUsd: 0.6, exhausted: true, budget: { monthlyUsdCap: 0.5 } });
  expect((await readJson(fetch(`${once.base}/v1/runs`), Runs)).totalCount).toBe(4);
}, 90_000);
