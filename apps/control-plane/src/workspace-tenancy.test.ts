/**
 * Workspaces, their budgets, outbound webhooks and reviews together over HTTP: the work of one workspace from its
 * start to its end beside that of another and of none, as a program that serves several customers has it. What each
 * of them does alone is in the tests beside this one. Here it is what one must never do to another.
 */
import { verifyDelivery } from "@domains/audit/testing";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Schema } from "effect";
import { expect, it, vi } from "vitest";
import { articleWorker, boot, postJson, pushRun, readJson, receiver } from "./testing";

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const EVENTS = ["run.waiting_for_review", "run.completed", "run.failed"] as const;

const Refusal = Schema.Struct({ error: Schema.String, code: Schema.String, details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)) });
const Step = Schema.Struct({
  next: Schema.String,
  spendLimit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ cap: Schema.String, millicents: Schema.Number }))),
  outcome: Schema.optionalKey(Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.Struct({ signature: Schema.String, message: Schema.String })) })),
});
const step = Schema.decodeUnknownSync(Step);
const Uploaded = Schema.Struct({ attachment: Schema.Struct({ artifactId: Schema.String, filename: Schema.String, mediaUrl: Schema.String, sha256: Schema.String }) });
const Body = Schema.Struct({ id: Schema.String, type: Schema.String, createdAt: Schema.String, data: Schema.Record(Schema.String, Schema.Json) });
const body = Schema.decodeUnknownSync(Schema.fromJsonString(Body));

/** The surface a run brings to its review, which shows what only its own workspace may see. */
const surfaceOf = (runId: string) => ({ html: `<h1>${runId}</h1><ol id="scenes"></ol><script>review.onContext(({ show }) => scenes.append(...show.scenes))</script>`, css: "li { color: teal }" });

/** A picture as a browser sends it with an answer. Only its id is believed. */
const sent = (artifactId: string) => ({ artifactId, name: "claimed.png", mimeType: "image/png", url: "https://elsewhere.example/claimed.png", bytes: 1, sha256: "claimed" });

/**
 * A control plane whose workspace `north` may spend $1 a month and $0.75 on one run, with one run at a time. Three
 * receivers are told of what runs do: one of north's, one of south's, and one of every run.
 */
const setup = async () => {
  const { base, log, srv } = await boot({ webhookPrivateAddresses: true });
  const hooks = `${base}/v1/outbound-webhooks`;
  const told = async (name: string, workspaceId?: string) => {
    const { got, url } = await receiver();
    const made = await postJson(hooks, { name, url, events: EVENTS, workbenchUrl: "https://factory.example", ...(workspaceId === undefined ? {} : { workspaceId }) });
    expect(made.status, name).toBe(201);
    const { webhook, signingSecretOnce } = await readJson(made, cp.outboundWebhooks.createOutboundWebhook.output);
    /** What it was sent so far, as `<event> <run>`. */
    const heard = () => got.map((delivery) => `${body(delivery.body).type} ${String(body(delivery.body).data["runId"])}`);
    return { got, heard, webhook, secret: signingSecretOnce };
  };
  const north = await told("North", "north");
  const south = await told("South", "south");
  const every = await told("Every", "*");
  const set = await fetch(`${base}/v1/workspaces/north/budget`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ monthlyUsdCap: 1, perRunUsdCap: 0.75, maxConcurrentRuns: 1 }) });
  expect(set.status).toBe(200);

  const worker = articleWorker(base, "worker-1");
  await worker.register();
  const push = (runId: string, workspaceId?: string) => pushRun(base, runId, workspaceId === undefined ? {} : { workspaceId });
  /** Carries the step "draft" out for what it costs, and says what the worker was told when it began. */
  const draft = async (runId: string, attempt: number, costMillicents: number) => {
    const began = step(await worker.call("start-step", runId, attempt, { name: "draft", kind: "step" }));
    await worker.call("finish-step", runId, attempt, { name: "draft", kind: "step", outcome: { ok: true, value: `The draft of ${runId}` }, durationMs: 5, costMillicents, providerId: "elevenlabs" });
    return began;
  };
  /** Holds the run at the review "look", with a surface of its own and something to show. */
  const show = async (runId: string, attempt: number) => {
    const wait = { kind: "review", name: "look", rewindTo: "draft", show: { scenes: [`Dawn of ${runId}`] }, surface: surfaceOf(runId) };
    expect(await worker.call("ask-wait", runId, attempt, { wait }), runId).toEqual({ state: "waiting" });
    await worker.call("leave-run", runId, attempt, { because: { reason: "waiting", names: ["look"] } });
  };
  const upload = async (runId: string, filename: string) =>
    (await readJson(fetch(`${base}/v1/runs/${runId}/attachments?filename=${filename}`, { method: "POST", headers: { "Content-Type": "image/png" }, body: PNG_1X1 }), Uploaded)).attachment;
  const subject = (runId: string) => readJson(fetch(`${base}/v1/runs/${runId}/review`), cp.runs.reviewRun.output);
  const usage = (workspaceId: string) => readJson(fetch(`${base}/v1/workspaces/${workspaceId}/usage`), cp.workspaceBudgets.getWorkspaceUsage.output);
  const waiting = async (query = "") => (await readJson(fetch(`${base}/v1/reviews${query}`), cp.runs.listWaitingReviews.output)).reviews.map(({ runId }) => runId).sort();
  /** Every row of every table, as text: also what is kept as bytes. */
  const kept = () =>
    srv.db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((table) => JSON.stringify(srv.db.raw.prepare(`SELECT * FROM "${String(table["name"])}"`).all(), (_, value: Schema.Json | Uint8Array | bigint) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : typeof value === "bigint" ? String(value) : value)))
      .join("\n");
  return { base, log, hooks, north, south, every, worker, push, draft, show, upload, subject, usage, waiting, kept };
};

/** Waits out the last moments of a month, as what follows is paid and counted within one. */
const withinOneMonth = async () => {
  const untilNextMonth = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1) - Date.now();
  if (untilNextMonth < 30_000) await new Promise((resolve) => setTimeout(resolve, untilNextMonth + 100));
};

// @spec INV-DISPATCH-119
it("keeps the runs, the reviews, the pictures, the money and the webhooks of one workspace apart from another's and from those of none", async () => {
  const { base, log, hooks, north, south, every, worker, push, draft, show, upload, subject, usage, waiting, kept } = await setup();
  await withinOneMonth();
  for (const [runId, workspaceId] of [["north-a", "north"], ["north-b", "north"], ["south-a", "south"], ["free-a", undefined]] as const) expect((await push(runId, workspaceId)).status, runId).toBe(200);

  // North may have one run under way. Its second waits in line, and holds nobody else's up.
  expect((await worker.claim())?.id).toBe("north-a");
  expect((await worker.claim())?.id).toBe("south-a");
  expect((await worker.claim())?.id).toBe("free-a");
  expect(await worker.claim()).toBeNull();
  const held = async (runId: string) => JSON.stringify((await readJson(fetch(`${base}/v1/runs/${runId}/diagnosis`), cp.runs.diagnoseRun.output)).findings);
  expect(await held("north-b")).toContain('"code":"workspace_concurrency"');

  // Only a step of north's run is told how far it may go.
  for (const runId of ["north-a", "south-a", "free-a"]) await worker.call("open-run", runId, 1);
  expect(await draft("north-a", 1, 40_000)).toMatchObject({ next: "run", spendLimit: { cap: "workspace-run", millicents: 75_000 } });
  expect((await draft("south-a", 1, 5_000)).spendLimit ?? null).toBeNull();
  expect((await draft("free-a", 1, 5_000)).spendLimit ?? null).toBeNull();
  for (const runId of ["north-a", "south-a", "free-a"]) await show(runId, 1);

  // A run that waits for a person is not under way, so north's second run is taken up now.
  expect((await worker.claim())?.id).toBe("north-b");
  await worker.call("open-run", "north-b", 1);

  // The review queue of a workspace has its own runs, with the surface each brought.
  expect(await waiting("?workspaceId=north")).toEqual(["north-a"]);
  expect(await waiting("?workspaceId=south")).toEqual(["south-a"]);
  expect(await waiting("?workspaceId=%20")).toEqual([]);
  expect(await waiting()).toEqual(["free-a", "north-a", "south-a"]);
  const shown = await subject("north-a");
  expect(shown).toMatchObject({ run: { id: "north-a", workspaceId: "north" }, surface: surfaceOf("north-a"), show: { scenes: ["Dawn of north-a"] }, review: { name: "look", sendsBackTo: "draft" } });
  expect(JSON.stringify(shown)).not.toMatch(/south|free-a/);
  expect(JSON.stringify(await subject("free-a"))).not.toMatch(/north|south/);

  // An answer takes the pictures of its own run alone: one of south's run is refused, and nothing is decided.
  const hands = await upload("north-a", "hands.png");
  const theirs = await upload("south-a", "theirs.png");
  const answer = (attachments: ReadonlyArray<object>) => postJson(`${base}/v1/approvals/${shown.review?.approvalId ?? ""}/resolve`, { decision: "rewind", reviewer: "ann", note: "Warmer", attachments });
  const refused = await answer([sent(hands.artifactId), sent(theirs.artifactId)]);
  expect([refused.status, (await readJson(refused, Refusal)).error]).toEqual([400, `Attachment "${theirs.artifactId}" not found for run "north-a"`]);
  expect(await waiting("?workspaceId=north")).toEqual(["north-a"]);
  expect((await answer([sent(hands.artifactId)])).status).toBe(200);
  expect(await waiting("?workspaceId=north")).toEqual([]);
  const Attachments = Schema.Struct({ attachments: Schema.Array(Schema.Struct({ artifactId: Schema.String })) });
  const attachedTo = async (runId: string) => (await readJson(fetch(`${base}/v1/runs/${runId}/attachments`), Attachments)).attachments.map(({ artifactId }) => artifactId);
  expect(await attachedTo("north-a")).toEqual([hands.artifactId]);
  expect(await attachedTo("south-a")).toEqual([theirs.artifactId]);

  // The surface of north's run may load from the folder of that run alone, and that folder serves no file of another run,
  // however the address is written.
  expect([hands.mediaUrl.startsWith("/v1/artifacts/north-a/"), theirs.mediaUrl.startsWith("/v1/artifacts/south-a/")]).toEqual([true, true]);
  expect((await fetch(`${base}${theirs.mediaUrl}`)).status).toBe(200);
  for (const written of [`..%2Fsouth-a%2F${theirs.filename}`, `..%252Fsouth-a%252F${theirs.filename}`, `..%5Csouth-a%5C${theirs.filename}`, `%2E%2E%2Fsouth-a%2F${theirs.filename}`, theirs.filename, `${theirs.filename}%00.png`]) {
    const got = await fetch(`${base}/v1/artifacts/north-a/${written}`);
    expect([400, 404], written).toContain(got.status);
    expect(Buffer.from(await got.arrayBuffer()).equals(PNG_1X1), written).toBe(false);
  }

  // Sent back, north's first run waits in line again: its second is under way.
  expect(await worker.claim()).toBeNull();
  expect(await draft("north-b", 1, 70_000)).toMatchObject({ next: "run", spendLimit: { cap: "workspace-month", millicents: 60_000 } });
  expect(await worker.finish("north-b", 1)).toEqual({ status: "passed" });

  // North has spent its month. Nothing more is started for it, by a push or by a file, and its queued run waits.
  const over = await push("north-c", "north");
  expect(over.status).toBe(402);
  const { details, ...said } = await readJson(over, Refusal);
  expect(said).toEqual({ error: 'Workspace "north" has spent $1.10 of its monthly budget of $1.00. Nothing more is started for it until the budget is raised or the next month (UTC) begins', code: "budget_exceeded" });
  expect(details).toMatchObject({ workspaceId: "north", cap: "monthly", capUsd: 1, spentUsd: 1.1, remainingUsd: 0 });
  expect(JSON.stringify(details)).not.toMatch(/south|free-a/);
  expect((await fetch(`${base}/v1/queues/default/push-csv?factoryId=example-editorial&workspaceId=north`, { method: "POST", body: "title\nTides\n" })).status).toBe(402);
  expect(await worker.claim()).toBeNull();
  expect(await held("north-a")).toContain('"code":"workspace_budget"');
  // South and a run of none are started and carried out as ever.
  expect((await push("south-b", "south")).status).toBe(200);
  expect((await worker.claim())?.id).toBe("south-b");
  await worker.call("open-run", "south-b", 1);
  expect(await worker.finish("south-b", 1, { costMillicents: 2_500, providerId: "elevenlabs" })).toEqual({ status: "passed" });

  // What each has spent is its own, as the workbench reads it.
  expect(await usage("north")).toMatchObject({ spentUsd: 1.1, remainingUsd: 0, exhausted: true, byFactory: [{ factoryId: "example-editorial", spentUsd: 1.1, runs: 2 }] });
  expect(await usage("south")).toMatchObject({ spentUsd: 0.075, remainingUsd: null, exhausted: false, budget: null });
  expect(await usage("NORTH")).toMatchObject({ spentUsd: 0, exhausted: false, budget: null });
  const today = new Date().toISOString().slice(0, 10);
  const spent = async (workspace: string) => (await readJson(fetch(`${base}/v1/analytics/outcomes?to=${today}&timeZone=UTC${workspace}`), cp.studio.getOutcomes.output)).range.spentMillicents;
  expect([await spent("&workspaceId=north"), await spent("&workspaceId=south"), await spent("&workspaceId=%20"), await spent("")]).toEqual([110_000, 7_500, 0, 122_500]);
  const { workspaces, runsWithoutWorkspace } = await readJson(fetch(`${base}/v1/workspaces`), cp.runTelemetry.listWorkspaces.output);
  expect(workspaces.map(({ workspaceId, runs }) => [workspaceId, runs]).sort()).toEqual([["north", 2], ["south", 2]]);
  expect(runsWithoutWorkspace).toBe(1);

  // With more for the month, the run that was sent back goes on. It is told what the reviewer attached, and what is left for one run.
  expect((await fetch(`${base}/v1/workspaces/north/budget`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ monthlyUsdCap: 5 }) })).status).toBe(200);
  expect((await worker.claim())?.id).toBe("north-a");
  expect(await worker.call("open-run", "north-a", 2)).toMatchObject({ workspaceId: "north", feedback: { step: "draft", note: "Warmer", attachments: [{ artifactId: hands.artifactId, name: hands.filename, url: hands.mediaUrl }] } });
  // The limit is what the run may have cost in all, and what its step cost before the review counts: $0.40 of it is spent.
  expect(await draft("north-a", 2, 35_000)).toMatchObject({ next: "run", spendLimit: { cap: "workspace-run", millicents: 75_000 } });
  // With the step done again it has cost what one run may, so it starts no further step and fails.
  const stopped = step(await worker.call("start-step", "north-a", 2, { name: "render", kind: "step" }));
  expect(stopped).toMatchObject({ next: "finished", outcome: { ok: false, error: { signature: "workspace_budget_exceeded" } } });
  expect(await worker.call("finish-run", "north-a", 2, { outcome: stopped.outcome })).toMatchObject({ status: "failed" });

  // Each receiver was told of its own runs, in the order of what happened, and the one of every run of all.
  await vi.waitFor(() => expect(every.got).toHaveLength(6), { timeout: 20_000, interval: 50 });
  await vi.waitFor(() => expect([north.got.length, south.got.length]).toEqual([3, 2]), { timeout: 20_000, interval: 50 });
  expect(north.heard()).toEqual(["run.waiting_for_review north-a", "run.completed north-b", "run.failed north-a"]);
  expect(south.heard()).toEqual(["run.waiting_for_review south-a", "run.completed south-b"]);
  expect(every.heard()).toEqual([
    "run.waiting_for_review north-a",
    "run.waiting_for_review south-a",
    "run.waiting_for_review free-a",
    "run.completed north-b",
    "run.completed south-b",
    "run.failed north-a",
  ]);
  for (const { body: text } of north.got) expect(text).not.toMatch(/south|free-a/);
  for (const { body: text } of south.got) expect(text).not.toMatch(/north|free-a/);
  expect(body(north.got[2]?.body ?? "")).toMatchObject({ type: "run.failed", data: { runId: "north-a", workspaceId: "north", status: "failed" } });
  expect(north.got[2]?.body).toContain("workspace_budget_exceeded");
  expect(body(every.got[2]?.body ?? "").data).not.toHaveProperty("workspaceId", "north");

  // A delivery is signed with the secret of its own webhook, and no other checks it.
  const secrets = [north.secret, south.secret, every.secret];
  expect(new Set(secrets).size).toBe(3);
  for (const receiver of [north, south, every]) {
    for (const { body: text, signature } of receiver.got) {
      expect(signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      expect(secrets.filter((secret) => verifyDelivery(secret, text, signature, new Date()))).toEqual([receiver.secret]);
    }
  }

  // What was sent can be read by webhook, and none lists what another was sent.
  const delivered = async (webhookId: string) => (await readJson(fetch(`${hooks}/${webhookId}/deliveries`), cp.outboundWebhooks.listOutboundWebhookDeliveries.output)).deliveries;
  await vi.waitFor(async () => expect((await delivered(every.webhook.id)).map(({ status }) => status)).toEqual(Array.from({ length: 6 }, () => "delivered")), { timeout: 20_000, interval: 50 });
  expect((await delivered(north.webhook.id)).map(({ runId }) => runId).sort()).toEqual(["north-a", "north-a", "north-b"]);
  expect((await delivered(south.webhook.id)).map(({ runId }) => runId).sort()).toEqual(["south-a", "south-b"]);

  // No answer and no line of the log holds a signing secret again: a hint of it at most.
  const { webhooks } = await readJson(fetch(hooks), cp.outboundWebhooks.listOutboundWebhooks.output);
  expect(webhooks.map(({ name, workspaceId }) => [name, workspaceId]).sort()).toEqual([["Every", "*"], ["North", "north"], ["South", "south"]]);
  const read = [hooks, `${hooks}/${north.webhook.id}`, `${hooks}/${north.webhook.id}/deliveries`, `${base}/v1/audit`, `${base}/v1/workspaces/north/usage`, `${base}/v1/runs/north-a/review`, `${base}/v1/alerts`];
  const answers = await Promise.all(read.map(async (url) => (await fetch(url)).text()));
  for (const secret of secrets) {
    for (const [at, text] of answers.entries()) expect(text, read[at]).not.toContain(secret);
    expect(log.join("\n")).not.toContain(secret);
  }
  expect(answers.join("\n")).not.toContain("whsec_");
  // Nor does a row of the database, where a backup or a copy of the file would take it along: it is kept encrypted.
  const rows = kept();
  expect(rows).toContain(north.webhook.id);
  for (const secret of secrets) expect(rows.includes(secret) || rows.includes(secret.slice("whsec_".length))).toBe(false);
}, 90_000);

// @spec INV-DISPATCH-118
it("counts a run that another run started for another workspace as that workspace's: its budget holds for it, and its webhooks hear of it", async () => {
  const { base, hooks, north, south, every, worker, push, draft, usage, waiting } = await setup();
  await withinOneMonth();
  // A webhook for a workspace whose name differs by its capitals alone is told nothing of north's.
  const shout = await receiver();
  expect((await postJson(hooks, { name: "Shout", url: shout.url, events: EVENTS, workspaceId: "NORTH" })).status).toBe(201);
  // A run cannot be put in "every workspace", which only a webhook can ask for.
  expect((await push("starred", "*")).status).toBe(400);

  expect((await push("south-parent", "south")).status).toBe(200);
  expect((await worker.claim())?.id).toBe("south-parent");
  await worker.call("open-run", "south-parent", 1);
  const child = (name: string, more: object = {}) => worker.call("ask-wait", "south-parent", 1, { wait: { kind: "child", name, factoryId: "example-editorial", title: name, input: { name }, ...more } });
  expect(await child("clip", { workspaceId: "north" })).toEqual({ state: "waiting" });
  const { runs } = await readJson(fetch(`${base}/v1/runs?workspaceId=north`), cp.runTelemetry.listRuns.output);
  expect(runs.map(({ title, workspace_id: workspace }) => [title, workspace])).toEqual([["clip", "north"]]);
  const clip = runs[0]?.id ?? "";

  // It is carried out under north's budget, and what it costs is north's alone.
  expect((await worker.claim())?.id).toBe(clip);
  await worker.call("open-run", clip, 1);
  expect(await draft(clip, 1, 100_000)).toMatchObject({ spendLimit: { cap: "workspace-run", millicents: 75_000 } });
  const wait = { kind: "review", name: "look", rewindTo: "draft", show: { scenes: ["Dusk"] }, surface: surfaceOf("clip") };
  expect(await worker.call("ask-wait", clip, 1, { wait })).toEqual({ state: "waiting" });
  await worker.call("leave-run", clip, 1, { because: { reason: "waiting", names: ["look"] } });
  expect(await waiting("?workspaceId=north")).toEqual([clip]);
  expect(await waiting("?workspaceId=south")).toEqual([]);
  expect(await usage("north")).toMatchObject({ spentUsd: 1, exhausted: true });
  expect(await usage("south")).toMatchObject({ spentUsd: 0, exhausted: false });

  // North's month is spent now, so south's run can start nothing more for it, and is told why. For itself it can.
  const refused = await child("second clip", { workspaceId: "north" });
  expect(refused).toMatchObject({ state: "ready", outcome: { ok: false, error: { signature: "workspace_budget_exceeded" } } });
  expect(await child("own clip")).toEqual({ state: "waiting" });
  expect((await readJson(fetch(`${base}/v1/runs?workspaceId=north`), cp.runTelemetry.listRuns.output)).totalCount).toBe(1);
  expect((await readJson(fetch(`${base}/v1/runs?workspaceId=south`), cp.runTelemetry.listRuns.output)).totalCount).toBe(2);

  await vi.waitFor(() => expect([north.heard(), every.heard()]).toEqual([[`run.waiting_for_review ${clip}`], [`run.waiting_for_review ${clip}`]]), { timeout: 20_000, interval: 50 });
  const toldOfClip = body(north.got[0]?.body ?? "").data;
  expect(toldOfClip).toMatchObject({ workspaceId: "north" });
  expect(String(toldOfClip["reviewUrl"])).toContain("https://factory.example/");
  // What the reviewer is shown stays in the workbench: a webhook is told where to decide, and nothing of the surface.
  expect(north.got[0]?.body).not.toMatch(/Dusk|<h1>|scenes/);
  expect([south.got, shout.got]).toEqual([[], []]);
}, 60_000);

// @spec INV-DISPATCH-121
it("gives the one run that a workspace may have under way to one of the workers that ask for it at the same moment", async () => {
  const { base, push } = await setup();
  for (const runId of ["n1", "n2", "n3", "n4"]) expect((await push(runId, "north")).status, runId).toBe(200);
  const workers = await Promise.all(
    ["worker-a", "worker-b", "worker-c", "worker-d"].map(async (workerId) => {
      const worker = articleWorker(base, workerId);
      await worker.register();
      return worker;
    }),
  );
  const first = await Promise.all(workers.map((worker) => worker.claim()));
  expect(first.flatMap((job) => (job === null ? [] : [job.id]))).toEqual(["n1"]);
  // Asking again changes nothing while it is under way, and a budget that lets two run at once lets one more in.
  expect((await Promise.all(workers.map((worker) => worker.claim()))).filter((job) => job !== null)).toEqual([]);
  expect((await fetch(`${base}/v1/workspaces/north/budget`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxConcurrentRuns: 2 }) })).status).toBe(200);
  const second = await Promise.all(workers.map((worker) => worker.claim()));
  expect(second.flatMap((job) => (job === null ? [] : [job.id]))).toEqual(["n2"]);
  expect(await readJson(fetch(`${base}/v1/workspaces/north/usage`), cp.workspaceBudgets.getWorkspaceUsage.output)).toMatchObject({ activeRuns: 4, runningRuns: 2 });
});
