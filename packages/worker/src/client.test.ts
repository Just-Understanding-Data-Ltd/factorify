import { Server as HttpServer } from "node:http";
import { Server } from "node:net";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import { controlPlaneCatalog } from "@factorify/application/control-plane/catalog";
import { defaultFactorifyConfig } from "@factorify/config";
import { boot } from "@factorify/control-plane/testing";
import { interceptFetch, must, run } from "@factorify/testing/testing";
import { Effect } from "effect";
import { type ControlPlaneClient, isTransient, makeControlPlaneClient, outcomeRetries, patiently, WorkerClientError } from "./client";
import { fakeControlPlane } from "./testing";

const clientOf = (baseUrl: string, workerId = "w1") => makeControlPlaneClient({ baseUrl, bearerToken: "t", workerId });

describe("a worker's calls to its control plane", () => {
  it.effect("are final when the control plane could never take them, and then nothing is sent", () => Effect.gen(function* () {
    const cp = yield* Effect.promise(() => fakeControlPlane());
    const beat = { inFlight: Number.NaN, cwnd: 1, ramFreeGb: 1, swapUsedMb: 0, diskFreeGb: 1, load: { queues: [], cpuBusy: 0 } };
    expect(isTransient(yield* Effect.flip(clientOf(cp.url).heartbeat(beat)))).toBe(false);
    // A URL leaves ".." out, which would be a request for something else.
    const lost = clientOf(cp.url, "..");
    expect(isTransient(yield* Effect.flip(lost.claim({ available: [] })))).toBe(false);
    expect(isTransient(yield* Effect.flip(lost.readPublishedFile({ runId: "run_a", attempt: 1, uri: "file:///a.png" })))).toBe(false);
    expect(cp.calls).toEqual([]);
  }));

  it.effect("say what the control plane answered, and may be made again after an outage", () => Effect.gen(function* () {
    const cp = yield* Effect.promise(() => fakeControlPlane((operation) => (operation === "claim" ? { status: 503, body: { error: "The database is busy" } } : { status: 400 })));
    const busy = yield* Effect.flip(clientOf(cp.url).claim({ available: [] }));
    expect(busy).toMatchObject({ status: 503, message: "HTTP 503: The database is busy" });
    expect(isTransient(busy)).toBe(true);
    const refused = yield* Effect.flip(clientOf(cp.url).complete({ runId: "run_a", attempt: 1, stageId: "tea", ok: false, durationMs: 1 }));
    expect(refused).toMatchObject({ status: 400, message: "HTTP 400" });
    expect(isTransient(refused)).toBe(false);
  }));

  // @spec INV-DISPATCH-012
  it("may be made again when no answer came, or one of 408, 425, 429 and from 500, and after no other", () => {
    const failed = (status?: number) => new WorkerClientError({ endpoint: "workers.claimRun", message: "It failed", ...(status === undefined ? {} : { status }) });
    const passing = [408, 425, 429, 500, 502, 503, 504, 599];
    expect(isTransient(failed())).toBe(true);
    expect(passing.filter((status) => !isTransient(failed(status)))).toEqual([]);
    expect(Array.from({ length: 100 }, (_, n) => 400 + n).filter((status) => isTransient(failed(status)))).toEqual([408, 425, 429]);
  });

  // @spec INV-DISPATCH-076
  it.live("may be made again by a newer worker when this one cannot read the answer, and only twice by this one", () => Effect.gen(function* () {
    const cp = yield* Effect.promise(() => fakeControlPlane(() => ({ body: { job: "run_a" } })));
    const unreadable = yield* Effect.flip(patiently(clientOf(cp.url).claim({ available: [] }), { baseMs: 1 }));
    expect(unreadable).toMatchObject({ undecodable: "answer", answer: { job: "run_a" } });
    expect(isTransient(unreadable)).toBe(true);
    expect(cp.calls).toHaveLength(3);

    const file = { runId: "run_a", attempt: 1, name: "page.txt", mimeType: "text/plain", path: resolve(import.meta.dirname, "../package.json"), sha256: "0", bytes: 1 };
    expect(yield* Effect.flip(patiently(clientOf(cp.url).uploadFile(file), { baseMs: 1 }))).toMatchObject({ undecodable: "answer", answer: { job: "run_a" } });
    expect(cp.calls).toHaveLength(6);
  }));

  // @spec INV-DISPATCH-012
  it.live("are made again soon after a long outage: no wait is longer than eight times the first", () => Effect.gen(function* () {
    let tries = 0;
    const cp = yield* Effect.promise(() => fakeControlPlane(() => ({ status: (tries += 1) <= 8 ? 503 : 200 })));
    const asked = Date.now();
    yield* patiently(clientOf(cp.url).drain(1_000), outcomeRetries(10));
    expect(cp.calls).toHaveLength(9);
    // 10, 20 and 40 ms, and then 80 at a time. Without a limit the last wait alone would be 1,280.
    expect(Date.now() - asked).toBeLessThan(1_200);
  }));

  // Read the other way round, a message written between the two would have no session, and another agent would answer it.
  it.effect("read a run's messages first and its sessions after them, and not the whole run", () => Effect.gen(function* () {
    const cp = yield* Effect.promise(() => fakeControlPlane((operation) => ({ body: { runId: "run a", [operation]: [] } })));
    expect(yield* clientOf(cp.url).getConversations("run a")).toEqual({ sessions: [], messages: [] });
    expect(cp.calls.map(({ path }) => path)).toEqual(["/v1/runs/run%20a/messages", "/v1/sessions"]);
  }));

  it.effect("find the agents of a control plane that describes them in a way this worker does not know", () => Effect.gen(function* () {
    const instance = { providerId: "router", protocol: "openai-compat", enabled: true, binaryPath: null, updatedAt: "1" };
    const cp = yield* Effect.promise(() => fakeControlPlane(() => ({ body: { providers: [{ ...instance, oauthStatus: "expired", offered: { models: [{ id: "m", options: [{ type: "slider" }] }] } }] } })));
    expect(yield* clientOf(cp.url).listProviders()).toEqual([instance]);
  }));

  it.live("have all their time again on every try", () => Effect.gen(function* () {
    let tries = 0;
    const cp = yield* Effect.promise(() => fakeControlPlane(() => ({ status: (tries += 1) === 1 ? 503 : 200 })));
    yield* patiently(clientOf(cp.url).drain(1_000), { baseMs: 1_100, times: 1 });
    expect(cp.calls).toHaveLength(2);
  }));

  // The control plane cut the largest films off after 30 minutes, and the worker sent them again from the start.
  it.effect("have as long to send the largest file as the control plane gives it to arrive", () => Effect.gen(function* () {
    const listen = vi.spyOn(Server.prototype, "listen");
    yield* Effect.promise(() => boot());
    const server = must(listen.mock.contexts.find((one) => one instanceof HttpServer), "the control plane's server");
    listen.mockRestore();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    interceptFetch(() => Response.json({ uri: "file:///film.mp4", sha256: "", mimeType: "video/mp4", bytes: 1 }));
    const bytes = defaultFactorifyConfig.storage.workerUploadMaxMb * 1024 * 1024;
    yield* clientOf("http://127.0.0.1:9").uploadFile({ runId: "run_a", attempt: 1, name: "film.mp4", mimeType: "video/mp4", path: import.meta.filename, sha256: "0", bytes });
    const [[worker] = []] = timeout.mock.calls;
    timeout.mockRestore();
    expect(worker).toBeGreaterThan(60 * 60_000);
    expect(server.requestTimeout).toBe(worker);
  }));
});

describe("a worker's token, on a control plane that asks everybody for one", () => {
  const WORKER = "a-token-for-workers";
  const secured = () => boot({ workerBearerToken: WORKER, operatorToken: "a-token-for-operators" });
  const held = { runId: "run_a", attempt: 1 };
  const step = { ...held, name: "draft" };
  const said = { stageId: "draft", sessionId: "s1" };
  const page = { sha256: "0".repeat(64), mimeType: "text/plain", bytes: 1 };

  /** Every call of the worker, by its name. A new one has to be put here too: without it this does not compile. */
  const calls = {
    lastHeard: (client) => client.lastHeard(),
    register: (client) => client.register({ hostSlug: "studio", name: "w1", capabilities: [], workflows: ["article@1"], maxConcurrency: 1 }),
    heartbeat: (client) => client.heartbeat({ inFlight: 0, cwnd: 1, ramFreeGb: 1, swapUsedMb: 0, diskFreeGb: 1, load: { queues: [], cpuBusy: 0 } }),
    claim: (client) => client.claim({ available: [] }),
    renewLease: (client) => client.renewLease(held.runId, held.attempt),
    openRun: (client) => client.openRun(held),
    startStep: (client) => client.startStep({ ...step, kind: "step" }),
    finishStep: (client) => client.finishStep({ ...step, kind: "step", outcome: { ok: true, value: 1 }, durationMs: 1 }),
    stopStep: (client) => client.stopStep({ ...step, costMillicents: 1 }),
    uploadFile: (client) => client.uploadFile({ ...held, ...page, name: "page.txt", path: import.meta.filename }),
    recordFile: (client) => client.recordFile({ ...held, ...page, uri: "file:///page.txt" }),
    pruneFiles: (client) => client.pruneFiles({ ...held, keepUris: [] }),
    readPublishedFile: (client) => client.readPublishedFile({ ...held, uri: "file:///page.txt" }),
    runFolders: (client) => client.runFolders({ runIds: [held.runId], freeGb: 500 }),
    askWait: (client) => client.askWait({ ...held, wait: { kind: "review", name: "look" } }),
    leaveRun: (client) => client.leaveRun({ ...held, because: { reason: "waiting", names: ["look"] } }),
    finishRun: (client) => client.finishRun({ ...held, outcome: { ok: true, value: 1 } }),
    complete: (client) => client.complete({ ...held, stageId: "draft", ok: false, durationMs: 1 }),
    readNews: (client) => client.readNews(held),
    readRun: (client) => client.readRun({ ...held, run: held.runId }),
    stopSupervised: (client) => client.stopSupervised({ ...held, reason: "Cold tea" }),
    startSupervised: (client) => client.startSupervised(held),
    recordChange: (client) => client.recordChange({ ...held, changeId: "c1", changed: "Hotter water" }),
    makeRunAgain: (client) => client.makeRunAgain({ ...held, run: held.runId, fromStep: "draft", note: "Hotter" }),
    tellPerson: (client) => client.tellPerson({ ...held, title: "Cold tea", detail: "Twice", needsThem: false }),
    upsertSession: (client) => client.upsertSession({ sessionId: "s1", nativeSessionId: "n1", providerId: "claude", protocol: "claude-agent-rpc" }),
    getConversations: (client) => client.getConversations(held.runId),
    postStreamEvent: (client) => client.postStreamEvent(held.runId, { ...said, itemType: "reasoning" }),
    postAgentMessage: (client) => client.postAgentMessage(held.runId, { ...said, role: "assistant", contentText: "Hello" }),
    upsertEnrichment: (client) => client.upsertEnrichment(held.runId, { enricherId: "tags" }),
    resolveProviderCredential: (client) => client.resolveProviderCredential("claude"),
    listProviders: (client) => client.listProviders(),
    listProviderLimits: (client) => client.listProviderLimits(),
    pollOAuthFlows: (client) => client.pollOAuthFlows(),
    updateOAuthFlow: (client) => client.updateOAuthFlow({ flowId: "missing", workerId: "w1", status: "failed" }),
    emitEvent: (client) => client.emitEvent({ eventType: "worker_booted", payload: {} }),
    drain: (client) => client.drain(5_000),
    deregister: (client) => client.deregister(5_000),
  } satisfies Readonly<Record<Exclude<keyof ControlPlaneClient, "baseUrl">, (client: ControlPlaneClient) => object>>;

  /** How each call went: `ok`, or the status it was refused with. */
  const answersTo = (baseUrl: string, bearerToken: string) => {
    const client = makeControlPlaneClient({ baseUrl, bearerToken, workerId: "w1" });
    const answer = (call: Effect.Effect<void, WorkerClientError>) => Effect.match(call, { onSuccess: () => "ok", onFailure: ({ status, message }) => status ?? message });
    return run(Effect.forEach(Object.entries(calls), ([name, call]) => Effect.map(answer(Effect.asVoid(call(client))), (how) => [name, how] as const))).then(Object.fromEntries);
  };

  it("lets it do all that a worker asks for", async () => {
    const { srv, base } = await secured();
    await run(srv.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: held.runId, title: "Tea", payloadJson: "{}" }] }));
    // Those that are refused are refused for what was sent: the token was good.
    const noSupervisor = Object.fromEntries(["readNews", "readRun", "stopSupervised", "startSupervised", "recordChange", "makeRunAgain", "tellPerson"].map((name) => [name, 404]));
    expect(await answersTo(base, WORKER)).toEqual({ ...Object.fromEntries(Object.keys(calls).map((name) => [name, "ok"])), uploadFile: 400, recordFile: 400, readPublishedFile: 400, finishRun: 409, complete: 409, ...noSupervisor });
  });

  it("does none of that for anybody without one", async () => {
    const { base } = await secured();
    expect(await answersTo(base, "a-token-of-somebody")).toEqual(Object.fromEntries(Object.keys(calls).map((name) => [name, 401])));
  });

  it("does not open to it what is for operators", async () => {
    const { base } = await secured();
    const operations = ["runs.get", "runs.cancel", "approvals.resolve", "signals.send", "queues.push", "config.get", "providers.update", "serviceAccounts.create", "admin.backupDb"];
    const statuses = await Promise.all(
      operations.map(async (id) => {
        const { method, path } = must(controlPlaneCatalog.find((entry) => entry.id === id), id).http;
        return (await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${WORKER}` } })).status;
      }),
    );
    expect(statuses).toEqual(operations.map(() => 401));
  });
});
