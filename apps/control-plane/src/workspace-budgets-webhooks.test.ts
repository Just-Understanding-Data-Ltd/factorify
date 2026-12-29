/** The budget of a workspace and the outbound webhooks over HTTP, against a control plane that listens, with a receiver that does too. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { verifyDelivery } from "@domains/audit/testing";
import { Schema } from "effect";
import { expect, it, onTestFinished, vi } from "vitest";
import { articleWorker, boot, postJson, pushRun, readJson } from "./testing";

const send = (url: string, method: "PUT" | "PATCH" | "DELETE" | "POST", body?: object | string) =>
  fetch(url, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }) });

const Budget = Schema.Struct({
  workspaceId: Schema.String,
  budget: Schema.NullOr(Schema.Struct({ perRunUsdCap: Schema.NullOr(Schema.Number), monthlyUsdCap: Schema.NullOr(Schema.Number), maxConcurrentRuns: Schema.NullOr(Schema.Number) })),
});
const Usage = Schema.Struct({
  spentUsd: Schema.Number,
  remainingUsd: Schema.NullOr(Schema.Number),
  exhausted: Schema.Boolean,
  activeRuns: Schema.Number,
  period: Schema.Struct({ start: Schema.String, end: Schema.String }),
  byFactory: Schema.Array(Schema.Struct({ factoryId: Schema.String, spentUsd: Schema.Number, runs: Schema.Number })),
});
const Refusal = Schema.Struct({ error: Schema.String, code: Schema.String, details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)) });
const Step = Schema.Struct({
  next: Schema.String,
  spendLimit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ cap: Schema.String, millicents: Schema.Number }))),
  outcome: Schema.optionalKey(Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.Struct({ signature: Schema.String, message: Schema.String })) })),
});
const Webhook = Schema.Struct({ id: Schema.String, url: Schema.String, workspaceId: Schema.String, secretHint: Schema.String, enabled: Schema.Boolean, lastStatus: Schema.NullOr(Schema.String), failureCount: Schema.Number });
const Created = Schema.Struct({ webhook: Webhook, signingSecretOnce: Schema.String });
const Deliveries = Schema.Struct({ deliveries: Schema.Array(Schema.Struct({ eventType: Schema.String, status: Schema.String, attempts: Schema.Number, responseStatus: Schema.NullOr(Schema.Number) })) });
const Body = Schema.Struct({ id: Schema.String, type: Schema.String, createdAt: Schema.String, data: Schema.Record(Schema.String, Schema.Json) });

// @spec INV-DISPATCH-120
it("keeps a workspace to its budget over HTTP: it is set, read and taken off, a start past it is refused with 402, and a run past it gets no further step", async () => {
  const { base } = await boot();
  const worker = articleWorker(base, "worker-1");
  await worker.register();
  const budget = `${base}/v1/workspaces/north/budget`;
  const usage = () => readJson(fetch(`${base}/v1/workspaces/north/usage`), Usage);

  // A workspace is not limited until somebody says so, and needs no run to be given a budget.
  expect(await readJson(fetch(budget), Budget)).toEqual({ workspaceId: "north", budget: null });
  expect(await usage()).toMatchObject({ spentUsd: 0, remainingUsd: null, exhausted: false, activeRuns: 0 });
  expect((await send(budget, "DELETE")).status).toBe(404);

  // What cannot be a limit is refused, and says which field it was.
  for (const body of ['{"monthlyUsdCap":-1}', '{"monthlyUsdCap":1e400}', '{"perRunUsdCap":"5"}', '{"maxConcurrentRuns":1.5}', '{"maxConcurrentRuns":0}', '{"monthlyUsdCap":10000000000}']) {
    const refused = await send(budget, "PUT", body);
    expect([refused.status, (await readJson(refused, Refusal)).code], body).toEqual([400, "bad_request"]);
  }
  expect((await send(`${base}/v1/workspaces/two%20words/budget`, "PUT", { monthlyUsdCap: 1 })).status).toBe(400);
  expect(await readJson(fetch(budget), Budget)).toEqual({ workspaceId: "north", budget: null });

  const set = await send(budget, "PUT", { monthlyUsdCap: 1, perRunUsdCap: 0.75, maxConcurrentRuns: 2 });
  expect(set.status).toBe(200);
  expect(await readJson(set, Budget)).toEqual({ workspaceId: "north", budget: { monthlyUsdCap: 1, perRunUsdCap: 0.75, maxConcurrentRuns: 2 } });
  expect(await readJson(fetch(budget), Budget)).toEqual({ workspaceId: "north", budget: { monthlyUsdCap: 1, perRunUsdCap: 0.75, maxConcurrentRuns: 2 } });

  // What follows is paid and counted on the clock of the day, within one month: in the last moments of a month it waits for the next.
  const untilNextMonth = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1) - Date.now();
  if (untilNextMonth < 20_000) await new Promise((resolve) => setTimeout(resolve, untilNextMonth + 100));
  expect((await pushRun(base, "n1", { workspaceId: "north" })).status).toBe(200);
  expect((await worker.claim())?.id).toBe("n1");
  await worker.call("open-run", "n1", 1);
  // The worker is told how far the step may go, and refuses a paid call past it before making it.
  const first = Schema.decodeUnknownSync(Step)(await worker.call("start-step", "n1", 1, { name: "draft", kind: "step" }));
  expect(first).toMatchObject({ next: "run", spendLimit: { cap: "workspace-run", millicents: 75_000 } });
  // A step can be billed for more than it was told all the same.
  await worker.call("finish-step", "n1", 1, { name: "draft", kind: "step", outcome: { ok: true, value: "The draft" }, durationMs: 5, costMillicents: 120_000, providerId: "elevenlabs" });

  const refused = await pushRun(base, "n2", { workspaceId: "north" });
  expect(refused.status).toBe(402);
  const { details, ...said } = await readJson(refused, Refusal);
  expect(said).toEqual({
    error: 'Workspace "north" has spent $1.20 of its monthly budget of $1.00. Nothing more is started for it until the budget is raised or the next month (UTC) begins',
    code: "budget_exceeded",
  });
  expect(details).toMatchObject({ workspaceId: "north", cap: "monthly", capUsd: 1, spentUsd: 1.2, remainingUsd: 0 });
  // Another workspace, and a run of none, are started as ever.
  expect((await pushRun(base, "s1", { workspaceId: "south" })).status).toBe(200);
  expect((await pushRun(base, "free")).status).toBe(200);

  const stopped = Schema.decodeUnknownSync(Step)(await worker.call("start-step", "n1", 1, { name: "render", kind: "step" }));
  expect(stopped).toMatchObject({ next: "finished", outcome: { ok: false, error: { signature: "workspace_budget_exceeded" } } });
  expect(await usage()).toMatchObject({ spentUsd: 1.2, remainingUsd: 0, exhausted: true, activeRuns: 1, byFactory: [{ factoryId: "example-editorial", spentUsd: 1.2, runs: 1 }] });

  // Raised, it starts runs again. Taken off, the workspace is as any other.
  expect((await send(budget, "PUT", { monthlyUsdCap: 5 })).status).toBe(200);
  expect(await readJson(fetch(budget), Budget)).toMatchObject({ budget: { monthlyUsdCap: 5, perRunUsdCap: null, maxConcurrentRuns: null } });
  // A PATCH changes what it names and keeps the rest, where a PUT is the whole budget. Neither leaves one without a limit.
  expect(await readJson(send(budget, "PATCH", { perRunUsdCap: 2, maxConcurrentRuns: 4 }), Budget)).toMatchObject({ budget: { monthlyUsdCap: 5, perRunUsdCap: 2, maxConcurrentRuns: 4 } });
  expect(await readJson(send(budget, "PATCH", { monthlyUsdCap: null, maxConcurrentRuns: null }), Budget)).toMatchObject({ budget: { monthlyUsdCap: null, perRunUsdCap: 2, maxConcurrentRuns: null } });
  expect((await send(budget, "PATCH", { perRunUsdCap: null })).status).toBe(400);
  expect((await send(budget, "PATCH", { perRunUsd: 3 })).status).toBe(400);
  expect(await readJson(fetch(budget), Budget)).toMatchObject({ budget: { monthlyUsdCap: null, perRunUsdCap: 2, maxConcurrentRuns: null } });
  expect((await pushRun(base, "n2", { workspaceId: "north" })).status).toBe(200);
  expect((await send(budget, "DELETE")).status).toBe(200);
  expect(await readJson(fetch(budget), Budget)).toEqual({ workspaceId: "north", budget: null });
  expect(await usage()).toMatchObject({ spentUsd: 1.2, remainingUsd: null, exhausted: false });
}, 60_000);

/** A receiver on this machine, which keeps what it is sent and says so to whoever waits for it. */
const receiver = async () => {
  const got: Array<{ readonly body: string; readonly signature: string | undefined; readonly event: string | undefined }> = [];
  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const header = (name: string) => {
        const value = request.headers[name];
        return typeof value === "string" ? value : undefined;
      };
      got.push({ body: Buffer.concat(chunks).toString("utf8"), signature: header("x-factorify-signature"), event: header("x-factorify-event") });
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const address: AddressInfo | string | null = server.address();
  return { got, url: `http://127.0.0.1:${address !== null && typeof address === "object" ? address.port : 0}/hooks/factorify` };
};

it("lists the budgets that there are over HTTP, also of a workspace without a run, which the list of workspaces leaves out", async () => {
  const { base } = await boot();
  const Budgets = Schema.Struct({ budgets: Schema.Array(Schema.Struct({ workspaceId: Schema.String, monthlyUsdCap: Schema.NullOr(Schema.Number), maxConcurrentRuns: Schema.NullOr(Schema.Number) })), totalCount: Schema.Number });
  const budgets = (query = "") => readJson(fetch(`${base}/v1/workspace-budgets${query}`), Budgets);
  expect(await budgets()).toEqual({ budgets: [], totalCount: 0 });

  expect((await send(`${base}/v1/workspaces/south/budget`, "PUT", { monthlyUsdCap: 0 })).status).toBe(200);
  expect((await send(`${base}/v1/workspaces/north/budget`, "PATCH", { maxConcurrentRuns: 2 })).status).toBe(200);
  expect(await budgets()).toEqual({
    budgets: [
      { workspaceId: "north", monthlyUsdCap: null, maxConcurrentRuns: 2 },
      { workspaceId: "south", monthlyUsdCap: 0, maxConcurrentRuns: null },
    ],
    totalCount: 2,
  });
  expect(await budgets("?limit=1")).toMatchObject({ budgets: [{ workspaceId: "north" }], totalCount: 2 });
  // Neither has a run, so neither is a workspace that runs belong to.
  expect(await readJson(fetch(`${base}/v1/workspaces`), Schema.Struct({ workspaces: Schema.Array(Schema.Struct({ workspaceId: Schema.String })) }))).toEqual({ workspaces: [] });

  expect((await send(`${base}/v1/workspaces/north/budget`, "DELETE")).status).toBe(200);
  expect(await budgets()).toMatchObject({ budgets: [{ workspaceId: "south" }], totalCount: 1 });
});

// @spec INV-DISPATCH-127
it("tells an outbound webhook of a run over HTTP, signed with the secret that only its making told", async () => {
  const { got, url } = await receiver();
  const hooks = (base: string) => `${base}/v1/outbound-webhooks`;

  // A control plane as it is started by default calls nothing on this machine or a private network.
  const strict = await boot();
  const inside = await postJson(hooks(strict.base), { name: "Product", url, events: ["run.completed"] });
  expect(inside.status).toBe(400);
  expect((await readJson(inside, Refusal)).error).toContain("leads to this machine or a private network, where a webhook is not sent");
  await strict.close();

  const { base } = await boot({ webhookPrivateAddresses: true });
  const made = await postJson(hooks(base), { name: "Product", url, events: ["run.completed", "run.failed"], workspaceId: "north" });
  expect(made.status).toBe(201);
  const { webhook, signingSecretOnce } = await readJson(made, Created);
  expect(signingSecretOnce).toMatch(/^whsec_[0-9a-f]{48}$/);
  expect(webhook).toMatchObject({ url, workspaceId: "north", enabled: true, lastStatus: null });
  for (const path of ["", `/${webhook.id}`]) expect(await (await fetch(`${hooks(base)}${path}`)).text(), path).not.toContain(signingSecretOnce);

  const pinged = await send(`${hooks(base)}/${webhook.id}/ping`, "POST");
  expect(pinged.status).toBe(202);
  const worker = articleWorker(base, "worker-1");
  await worker.register();
  // A run of another workspace is none of its business. Its own is, when it ends.
  for (const [runId, workspaceId] of [["s1", "south"], ["n1", "north"]] as const) {
    expect((await pushRun(base, runId, { workspaceId })).status).toBe(200);
    expect((await worker.claim())?.id).toBe(runId);
    await worker.call("open-run", runId, 1);
    expect(await worker.finish(runId, 1, { costMillicents: 2500, providerId: "elevenlabs" })).toEqual({ status: "passed" });
  }

  await vi.waitFor(() => expect(got).toHaveLength(2), { timeout: 15_000, interval: 50 });
  const [ping, completed] = got.map(({ body }) => Schema.decodeUnknownSync(Schema.fromJsonString(Body))(body));
  expect(ping).toMatchObject({ type: "webhook.ping", data: { webhookId: webhook.id } });
  expect(completed).toMatchObject({ type: "run.completed", data: { runId: "n1", factoryId: "example-editorial", workspaceId: "north", status: "passed", costUsd: 0.025, title: "n1" } });
  expect(got.map(({ event }) => event)).toEqual(["webhook.ping", "run.completed"]);
  for (const { body, signature } of got) {
    expect(signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifyDelivery(signingSecretOnce, body, signature, new Date())).toBe(true);
    expect(verifyDelivery("whsec_another", body, signature, new Date())).toBe(false);
    expect(verifyDelivery(signingSecretOnce, body, signature, new Date(Date.now() + 3_600_000))).toBe(false);
  }

  // How it went can be read: by delivery, and on the webhook.
  await vi.waitFor(
    async () => {
      const { deliveries } = await readJson(fetch(`${hooks(base)}/${webhook.id}/deliveries`), Deliveries);
      expect(deliveries).toEqual([
        { eventType: "run.completed", status: "delivered", attempts: 1, responseStatus: 204 },
        { eventType: "webhook.ping", status: "delivered", attempts: 1, responseStatus: 204 },
      ]);
    },
    { timeout: 15_000, interval: 50 },
  );
  expect((await readJson(fetch(`${hooks(base)}/${webhook.id}`), Schema.Struct({ webhook: Webhook }))).webhook).toMatchObject({ lastStatus: "delivered", failureCount: 0, enabled: true });

  // A new secret is told once more, and the old one signs nothing from then on.
  const rotated = await readJson(send(`${hooks(base)}/${webhook.id}/rotate-secret`, "POST"), Created);
  expect(rotated.signingSecretOnce).not.toBe(signingSecretOnce);
  await send(`${hooks(base)}/${webhook.id}/ping`, "POST");
  await vi.waitFor(() => expect(got).toHaveLength(3), { timeout: 15_000, interval: 50 });
  expect(verifyDelivery(rotated.signingSecretOnce, got[2]?.body ?? "", got[2]?.signature, new Date())).toBe(true);
  expect(verifyDelivery(signingSecretOnce, got[2]?.body ?? "", got[2]?.signature, new Date())).toBe(false);

  expect((await send(`${hooks(base)}/${webhook.id}`, "DELETE")).status).toBe(200);
  expect((await fetch(`${hooks(base)}/${webhook.id}`)).status).toBe(404);
}, 60_000);
