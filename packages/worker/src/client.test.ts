import { failureOf, run } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { isTransient, makeControlPlaneClient, patiently } from "./client";
import { fakeControlPlanes } from "./test-support";

const fake = fakeControlPlanes();
const clientOf = (baseUrl: string, workerId = "w1") => makeControlPlaneClient({ baseUrl, bearerToken: "t", workerId });

describe("a worker's calls to its control plane", () => {
  it("are final when the control plane could never take them, and then nothing is sent", async () => {
    const cp = await fake();
    const beat = { inFlight: Number.NaN, cwnd: 1, ramFreeGb: 1, swapUsedMb: 0, diskFreeGb: 1, load: { queues: [], cpuBusy: 0 } };
    expect(isTransient(await failureOf(clientOf(cp.url).heartbeat(beat)))).toBe(false);
    // A URL leaves ".." out, which would be a request for something else.
    const lost = clientOf(cp.url, "..");
    expect(isTransient(await failureOf(lost.claim({ available: [] })))).toBe(false);
    expect(isTransient(await failureOf(lost.readPublishedFile({ runId: "run_a", attempt: 1, uri: "file:///a.png" })))).toBe(false);
    expect(cp.calls).toEqual([]);
  });

  it("say what the control plane answered, and may be made again after an outage", async () => {
    const cp = await fake((operation) => (operation === "claim" ? { status: 503, body: { error: "The database is busy" } } : { status: 400 }));
    const busy = await failureOf(clientOf(cp.url).claim({ available: [] }));
    expect(busy).toMatchObject({ status: 503, message: "HTTP 503: The database is busy" });
    expect(isTransient(busy)).toBe(true);
    const refused = await failureOf(clientOf(cp.url).complete({ runId: "run_a", attempt: 1, stageId: "tea", ok: false, durationMs: 1 }));
    expect(refused).toMatchObject({ status: 400, message: "HTTP 400" });
    expect(isTransient(refused)).toBe(false);
  });

  // @spec INV-DISPATCH-076
  it("may be made again by a newer worker when this one cannot read the answer, and not by this one", async () => {
    const cp = await fake(() => ({ body: { job: "run_a" } }));
    const unreadable = await failureOf(patiently(clientOf(cp.url).claim({ available: [] }), { baseMs: 1 }));
    expect(unreadable).toMatchObject({ undecodable: "answer", answer: { job: "run_a" } });
    expect(isTransient(unreadable)).toBe(true);
    expect(cp.calls).toHaveLength(1);
  });

  // Read the other way round, a message written between the two would have no session, and another agent would answer it.
  it("read a run's messages first and its sessions after them, and not the whole run", async () => {
    const cp = await fake((operation) => ({ body: { runId: "run a", [operation]: [] } }));
    expect(await run(clientOf(cp.url).getConversations("run a"))).toEqual({ sessions: [], messages: [] });
    expect(cp.calls.map(({ path }) => path)).toEqual(["/v1/runs/run%20a/messages", "/v1/sessions"]);
  });

  it("find the agents of a control plane that describes them in a way this worker does not know", async () => {
    const instance = { providerId: "router", protocol: "openai-compat", enabled: true, binaryPath: null, updatedAt: "1" };
    const cp = await fake(() => ({ body: { providers: [{ ...instance, oauthStatus: "expired", offered: { models: [{ id: "m", options: [{ type: "slider" }] }] } }] } }));
    expect(await run(clientOf(cp.url).listProviders())).toEqual([instance]);
  });

  it("have all their time again on every try", async () => {
    let tries = 0;
    const cp = await fake(() => ({ status: (tries += 1) === 1 ? 503 : 200 }));
    await run(patiently(clientOf(cp.url).drain(1_000), { baseMs: 1_100, times: 1 }));
    expect(cp.calls).toHaveLength(2);
  });
});
