import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  controlPlaneCatalog,
  controlPlaneContracts as cp,
  findCatalogEntry,
  makeControlPlaneClient,
  pathParameters,
} from "@factorify/application/control-plane/catalog";
import { failureOf, must } from "@factorify/testing/testing";
import { boot, Enqueued, readJson, ScheduleCreated } from "./testing";

/** Every request the client sends, by method and URL, passed on to the real fetch. */
const recordingFetch = () => {
  const sent: Array<{ readonly method: string; readonly url: string; readonly contentType: string | null }> = [];
  const fetchImpl = (url: string, init: RequestInit) => {
    sent.push({ method: init.method ?? "GET", url, contentType: new Headers(init.headers).get("content-type") });
    return fetch(url, init);
  };
  return { sent, fetchImpl };
};

describe("control-plane client against the HTTP adapter", () => {
  it("sends a JSON body, fills path parameters and puts GET fields in the query string", async () => {
    const { base } = await boot();
    const { sent, fetchImpl } = recordingFetch();
    const client = makeControlPlaneClient({ baseUrl: `${base}/`, fetch: fetchImpl });

    const created = await Effect.runPromise(
      client.call(cp.schedules.createSchedule, { name: "Nightly", factoryId: "example-editorial", cronExpr: "0 7 * * *" }),
    );
    expect(created.status).toBe(201);
    const scheduleId = Schema.decodeUnknownSync(ScheduleCreated)(created.body).schedule.id;
    expect(sent[0]).toEqual({ method: "POST", url: `${base}/v1/schedules`, contentType: "application/json" });

    const read = await Effect.runPromise(client.call(cp.schedules.getSchedule, { scheduleId }));
    expect(sent[1]?.url).toBe(`${base}/v1/schedules/${scheduleId}`);
    expect(read.text).toBe(await (await fetch(`${base}/v1/schedules/${scheduleId}`)).text());

    await readJson(
      fetch(`${base}/v1/queues/default/push`, {
        method: "POST",
        body: JSON.stringify({ factoryId: "example-editorial", items: [{ title: "Rivers", payloadJson: "{}" }] }),
      }),
      Enqueued,
    );
    const runs = await Effect.runPromise(client.call(cp.runTelemetry.listRuns, { factoryId: "example-editorial", limit: "1" }));
    expect(sent[2]).toEqual({ method: "GET", url: `${base}/v1/runs?factoryId=example-editorial&limit=1`, contentType: null });
    expect(runs.text).toBe(await (await fetch(`${base}/v1/runs?factoryId=example-editorial&limit=1`)).text());
  });

  it("sends a raw-body field as the body and the rest in the query string", async () => {
    const { base } = await boot();
    const { sent, fetchImpl } = recordingFetch();
    const client = makeControlPlaneClient({ baseUrl: base, fetch: fetchImpl });
    const pushed = await Effect.runPromise(
      client.call(
        cp.queues.pushCsvToQueue,
        { queueId: "morning", csv: "title\nHello\nWorld\n", factoryId: "example-editorial" },
        { headers: { "Content-Type": "text/csv" } },
      ),
    );
    expect(Schema.decodeUnknownSync(Enqueued)(pushed.body).enqueued).toHaveLength(2);
    expect(sent[0]).toEqual({
      method: "POST",
      url: `${base}/v1/queues/morning/push-csv?factoryId=example-editorial`,
      contentType: "text/csv",
    });
  });

  it("fails with the status and the server's error body", async () => {
    const { base } = await boot();
    const client = makeControlPlaneClient({ baseUrl: base });
    const error = await failureOf(client.call(cp.schedules.getSchedule, { scheduleId: "missing" }));
    expect(error).toMatchObject({
      reason: "status",
      status: 404,
      body: { error: 'Schedule "missing" not found', code: "not_found" },
      message: 'Schedule "missing" not found',
    });
  });

  it("sends the client's headers, so a worker route needs the token exactly as over plain HTTP", async () => {
    const { base } = await boot({ workerBearerToken: "secret-tok" });
    const worker = { workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: ["gpu:heavy"], workflows: ["article@1"] };
    const anonymous = makeControlPlaneClient({ baseUrl: base });
    const refused = await failureOf(anonymous.call(cp.workers.registerWorker, worker));
    expect(refused).toMatchObject({ reason: "status", status: 401, body: { code: "unauthorized" } });

    const authorised = makeControlPlaneClient({ baseUrl: base, headers: { Authorization: "Bearer secret-tok" } });
    const registered = await Effect.runPromise(authorised.call(cp.workers.registerWorker, worker));
    expect(registered.status).toBeLessThan(300);
  });

  it.effect("refuses input the server would refuse, without sending it", () => Effect.gen(function* () {
    const { sent, fetchImpl } = recordingFetch();
    const client = makeControlPlaneClient({ baseUrl: "http://127.0.0.1:9", fetch: fetchImpl });
    const entry = must(findCatalogEntry("schedules.create"), "schedules.create");
    const missingCron = yield* Effect.flip(client.call(entry, { name: "Nightly", factoryId: "f" }));
    expect(missingCron.reason).toBe("input");
    expect(missingCron.message).toContain("schedules.create");
    const missingPath = yield* Effect.flip(client.call(cp.schedules.getSchedule, { scheduleId: "" }));
    expect(missingPath.reason).toBe("input");
    const nestedQuery = yield* Effect.flip(client.call(must(findCatalogEntry("runs.list"), "runs.list"), { factoryId: ["a", "b"] }));
    expect(nestedQuery.reason).toBe("input");
    expect(sent).toEqual([]);
  }));

  it("leaves out a field without a value, also inside another, as JSON does", async () => {
    const { base } = await boot();
    const client = makeControlPlaneClient({ baseUrl: base });
    await Effect.runPromise(client.call(cp.workers.registerWorker, { workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: [], version: undefined }));
    const beat = await Effect.runPromise(client.call(cp.workers.heartbeatWorker, { workerId: "w1", inFlight: 0, load: { queues: [], cpuBusy: 0.5, gpuBusy: undefined } }));
    expect(beat.status).toBe(200);
  });

  // A URL leaves out "." and "..", so `DELETE /v1/providers/./key` would delete a provider called "key".
  it.effect.each(["", ".", ".."])("refuses the path value %j, which would lead to another operation", (value) => Effect.gen(function* () {
    const { sent, fetchImpl } = recordingFetch();
    const client = makeControlPlaneClient({ baseUrl: "http://127.0.0.1:9", fetch: fetchImpl });
    const entries = controlPlaneCatalog.filter(({ http }) => http.path.includes("/:"));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const names = pathParameters(entry.http.path);
      for (const unsafe of names) {
        const error = yield* Effect.flip(client.call(entry, Object.fromEntries(names.map((name) => [name, name === unsafe ? value : "x"]))));
        expect(error, entry.id).toMatchObject({ reason: "input", message: `${entry.id}: path parameter ${unsafe} needs a value, and not "." or ".."` });
      }
    }
    expect(sent).toEqual([]);
  }));

  it("asks at the path an operation had before when it can, since an older control plane knows no other", async () => {
    const { base } = await boot();
    const { sent, fetchImpl } = recordingFetch();
    const client = makeControlPlaneClient({ baseUrl: base, fetch: fetchImpl });
    const { body } = await Effect.runPromise(
      client.call(cp.queues.pushToQueue, { queueId: "default", factoryId: "example-editorial", items: [{ runId: "run_1", title: "One", payloadJson: "{}" }] }),
    );
    expect(body).toMatchObject({ enqueued: ["run_1"] });
    await Effect.runPromise(client.call(cp.refs.recordRef, { runId: "run_1", system: "cms", kind: "article", externalId: "a/1", publishedAt: "2026-06-01T10:00:00Z" }));
    const views = { metricKey: "views", value: 3, unit: "count", source: "api", observedAt: "2026-06-01T12:00:00Z" } as const;
    const byRun = await Effect.runPromise(client.ask(cp.runTelemetry.recordRunMetric, { runId: "run_1", ...views }));
    const byRef = await Effect.runPromise(client.ask(cp.runTelemetry.recordRunMetric, { ref: { system: "cms", kind: "article", externalId: "a/1" }, ...views }));
    expect([byRun.value.runId, byRun.value.lagHours, byRef.value.runId, byRef.value.lagHours]).toEqual(["run_1", undefined, "run_1", 2]);
    expect(sent.slice(-2).map(({ url }) => url)).toEqual([`${base}/v1/runs/run_1/metrics`, `${base}/v1/metrics`]);
    expect((await Effect.runPromise(client.ask(cp.refs.findRef, { system: "cms", kind: "article", externalId: "a/1" }))).value.ref.run_id).toBe("run_1");
  });

  it("gives the answer an operation declares, with only the fields it knows", async () => {
    const { base } = await boot();
    const { value, text } = await Effect.runPromise(makeControlPlaneClient({ baseUrl: base }).ask(cp.factories.getReviewSettings, { factoryId: "example-editorial" }));
    expect(value.settings.mode).toBe("single");
    expect(JSON.stringify(value)).toBe(text);

    const answering = (answer: object) => makeControlPlaneClient({ baseUrl: base, fetch: async () => Response.json(answer) });
    const tally = { factoryId: "f", by: "arm", one: "a", other: "b", oneBetter: 2, otherBetter: 1, same: 0, chance: 1 };
    const newer = await Effect.runPromise(answering({ contests: [{ ...tally, addedLater: 1 }] }).ask(cp.comparisons.tallyComparisons, {}));
    expect(newer.value).toEqual({ contests: [tally] });
    const other = await failureOf(answering({ hello: true }).ask(cp.comparisons.tallyComparisons, {}));
    expect(other).toMatchObject({ reason: "decode", status: 200, body: { hello: true }, message: 'comparisons.tally: the answer is not as declared: Missing key\n  at ["contests"]' });
  });

  it("reports a control plane that does not answer as a transport failure", async () => {
    const { base, close } = await boot();
    await close();
    const error = await failureOf(makeControlPlaneClient({ baseUrl: base }).call(cp.queues.listQueues, {}));
    expect(error).toMatchObject({ reason: "transport", status: 0, text: "" });
  });
});
