import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { defaultFactorifyConfig } from "@tx-agent-kit/config";
import { articleWorker, must, readJson, testServers } from "./test-http";

describe("Chaos, security, Crash Recovery, Concurrency & Range 206", () => {
  const { boot, tempDir, exampleVerticals } = testServers();

  it("survives full server crash/restart preserving the step journal, a pending review, SessionStore, and custom AnnotationView", async () => {
    const dir = tempDir();
    const verticalsDir = exampleVerticals();

    const { base: base1, close: close1 } = await boot({ dir, verticalsDir, workerBearerToken: "tok" });
    const pushed = await readJson(
      fetch(`${base1}/v1/queues/q1/push`, {
        method: "POST",
        body: JSON.stringify({
          factoryId: "example-editorial",
          items: [{ runId: "crash-run-1", title: "Crash Test", payloadJson: "not-even-valid-json" }],
        }),
      }),
      Schema.Struct({ ok: Schema.Boolean, enqueued: Schema.Array(Schema.String) }),
    );
    expect(pushed.ok).toBe(true);
    expect(pushed.enqueued).toEqual(["crash-run-1"]);
    const worker1 = articleWorker(base1, "w-crash", "tok");
    await worker1.register();
    expect(await worker1.claim()).toMatchObject({ id: "crash-run-1", attempts: 1 });
    // The payload was not JSON: the workflow starts with an empty input.
    expect(await worker1.call("open-run", "crash-run-1", 1)).toMatchObject({ input: {}, finished: [] });

    // A paid step, then a review that puts the run down; then a SessionStore entry and a custom AnnotationView
    expect(await worker1.call("start-step", "crash-run-1", 1, { name: "draft", kind: "step" })).toMatchObject({ next: "run" });
    await worker1.call("finish-step", "crash-run-1", 1, {
      name: "draft",
      kind: "step",
      outcome: { ok: true, value: { audio: "take-1" } },
      durationMs: 5,
      costMillicents: 1500,
      providerId: "elevenlabs",
    });
    expect(await worker1.call("ask-wait", "crash-run-1", 1, { wait: { kind: "review", name: "human-review" } })).toEqual({ state: "waiting" });
    expect(await worker1.call("leave-run", "crash-run-1", 1, { because: { reason: "waiting", names: ["human-review"] } })).toEqual({
      status: "waiting-human-review",
    });

    await fetch(`${base1}/v1/sessions`, {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
      body: JSON.stringify({
        sessionId: "canon-crash-1",
        runId: "crash-run-1",
        protocol: "acp",
        providerId: "agy-gemini",
        nativeSessionId: "agy-conv-777",
      }),
    });

    await fetch(`${base1}/v1/factories/example-editorial/annotation-view`, {
      method: "PUT",
      body: JSON.stringify({
        id: "view:persisted",
        factoryId: "example-editorial",
        presetName: "crash-survivor",
        tableColumns: ["runId", "status"],
        defaultFilters: { unannotatedOnly: false },
        viewerPanels: ["primary-output"],
        verdictActions: [{ id: "ok", label: "OK", hotkey: "G", tone: "positive", workflowDecision: "approved" }],
        visibleCriterionIds: [],
        quickTags: ["tag1"],
        autoPlay: false,
        autoAdvance: false,
        mobileCompactMode: true,
      }),
    });

    // Stop the server, then boot a second one on the same SQLite file
    await close1();
    const { base: base2 } = await boot({ dir, verticalsDir, workerBearerToken: "tok" });

    // Pending approval survived restart and supports surgical rewind!
    const aprs = await readJson(
      fetch(`${base2}/v1/approvals`),
      Schema.Struct({ approvals: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    );
    expect(aprs.approvals).toHaveLength(1);
    const rewind = await readJson(
      fetch(`${base2}/v1/approvals/${must(aprs.approvals[0], "a pending approval").id}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          decision: "rewind",
          reviewer: "reviewer@example.com",
          note: "Tighten hook",
          rewindToStage: "draft",
        }),
      }),
      Schema.Struct({ nextStatus: Schema.String }),
    );
    expect(rewind.nextStatus).toBe("queued");
    // The next attempt starts at the draft again, and is told why and what it was. The money spent stays spent.
    const worker2 = articleWorker(base2, "w-crash", "tok");
    await worker2.register();
    expect(await worker2.claim()).toMatchObject({ id: "crash-run-1", attempts: 2 });
    expect(await worker2.call("open-run", "crash-run-1", 2)).toMatchObject({
      finished: [],
      feedback: { step: "draft", note: "Tighten hook", previous: { audio: "take-1" } },
    });
    expect(await worker2.call("start-step", "crash-run-1", 2, { name: "draft", kind: "step" })).toEqual({ next: "run", runSpentMillicents: 1500 });

    // SessionStore & custom AnnotationView survived restart
    const sess = await readJson(
      fetch(`${base2}/v1/sessions/canon-crash-1`),
      Schema.Struct({ session: Schema.Struct({ native_session_id: Schema.String }) }),
    );
    expect(sess.session.native_session_id).toBe("agy-conv-777");

    const view = await readJson(
      fetch(`${base2}/v1/factories/example-editorial/annotation-view`),
      Schema.Struct({ config: Schema.Struct({ presetName: Schema.String }) }),
    );
    expect(view.config.presetName).toBe("crash-survivor");
  });

  it("takes a paid step's outcome from the journal after a crash, and does not pay for it again", async () => {
    const dir = tempDir();
    const verticalsDir = exampleVerticals();
    const first = await boot({ dir, verticalsDir, workerBearerToken: "tok" });
    await fetch(`${first.base}/v1/queues/q1/push`, {
      method: "POST",
      body: JSON.stringify({ factoryId: "example-editorial", items: [{ runId: "paid", title: "Paid", payloadJson: "{}" }] }),
    });
    const worker1 = articleWorker(first.base, "w1", "tok");
    await worker1.register();
    await worker1.claim();
    await worker1.call("start-step", "paid", 1, { name: "voice", kind: "step" });
    const outcome = { ok: true, value: { seconds: 12 } };
    await worker1.call("finish-step", "paid", 1, { name: "voice", kind: "step", outcome, durationMs: 5, costMillicents: 1500, providerId: "elevenlabs" });

    // The server stops with the run still leased, and the worker is not heard from again.
    await first.close();
    const { srv, base } = await boot({ dir, verticalsDir, workerBearerToken: "tok" });
    const longAgo = new Date(Date.now() - 120_000).toISOString();
    await Effect.runPromise(srv.db.run(`UPDATE workers SET last_heartbeat_at = ?`, [longAgo]));
    await Effect.runPromise(srv.execRepo.reclaimStaleWorkers({ ttlSec: 90, retry: { ...defaultFactorifyConfig.retry, initialIntervalSec: 0 }, now: new Date() }));

    const worker2 = articleWorker(base, "w2", "tok");
    await worker2.register();
    expect(await worker2.claim()).toMatchObject({ id: "paid", attempts: 2 });
    expect(await worker2.call("open-run", "paid", 2)).toMatchObject({ finished: [{ name: "voice", kind: "step", outcome }] });
    expect(await worker2.call("start-step", "paid", 2, { name: "voice", kind: "step" })).toEqual({ next: "finished", outcome });
    // The worker that crashed cannot write to the run any more.
    const late = await fetch(`${base}/v1/workers/w1/start-step`, {
      method: "POST",
      headers: { Authorization: "Bearer tok" },
      body: JSON.stringify({ runId: "paid", attempt: 1, name: "cut", kind: "step" }),
    });
    expect(late.status).toBe(409);
    expect((await Effect.runPromise(srv.execRepo.getRun("paid")))?.cost_millicents).toBe(1500);
  });

  it("enforces atomic single-winner concurrent claim, stale worker 90s reclaim, draining guard, path traversal 400, and Range 206/416", async () => {
    const { srv, base, dir } = await boot({ verticalsDir: exampleVerticals(), workerBearerToken: "secret" });
    const auth = { Authorization: "Bearer secret" };

    // Register 2 workers
    const workers = ["w-alpha", "w-beta"].map((id) => articleWorker(base, id, "secret"));
    for (const worker of workers) await worker.register();

    // Push exactly 1 run; race both workers concurrently to claim it
    await fetch(`${base}/v1/queues/race-q/push`, {
      method: "POST",
      body: JSON.stringify({
        factoryId: "example-editorial",
        items: [{ runId: "race-1", title: "Single Job", payloadJson: "{}" }],
      }),
    });
    const claims = await Promise.all(workers.map((worker) => worker.claim()));
    expect(claims.filter((job) => job !== null)).toHaveLength(1);

    // Force winning worker stale (>90s ago) and trigger reclaim -> run returns to queued!
    const staleTs = new Date(Date.now() - 120_000).toISOString();
    await Effect.runPromise(srv.db.run(`UPDATE workers SET last_heartbeat_at = ?`, [staleTs]));
    const reclaimed = await Effect.runPromise(srv.execRepo.reclaimStaleWorkers({ ttlSec: 90, retry: defaultFactorifyConfig.retry, now: new Date() }));
    expect(reclaimed.reclaimedRuns).toBe(1);
    expect(reclaimed.offlineWorkers).toHaveLength(2);

    // Re-register w-beta, drain it, and prove draining worker cannot claim new jobs
    const beta = articleWorker(base, "w-beta", "secret");
    await beta.register();
    await Effect.runPromise(srv.db.run(`UPDATE factory_runs SET not_before = NULL WHERE id = 'race-1'`));
    await fetch(`${base}/v1/workers/w-beta/drain`, { method: "POST", headers: auth, body: "{}" });
    expect(await beta.claim()).toBeNull();

    // Security: path traversal must return 400
    const trav = await fetch(`${base}/v1/artifacts/race-1/..%2Fetc%2Fpasswd`);
    expect(trav.status).toBe(400);

    // Security: unauthenticated worker mutation must return 401
    const unauthComplete = await fetch(`${base}/v1/workers/w-beta/complete`, {
      method: "POST",
      body: JSON.stringify({ runId: "race-1", stageId: "x", ok: true, durationMs: 1 }),
    });
    expect(unauthComplete.status).toBe(401);

    // HTTP Range 206 & 416 verification on local artifact
    // Local artifacts are served only from inside the artifacts root (next to the db by default).
    mkdirSync(join(dir, "artifacts"), { recursive: true });
    const sampleFile = join(dir, "artifacts", "sample.mp4");
    writeFileSync(sampleFile, Buffer.from("0123456789abcdef"));
    await Effect.runPromise(
      srv.runArtifacts.record({
        runId: "race-1",
        filename: "sample.mp4",
        mimeType: "video/mp4",
        backend: "local-fs",
        storageKey: "runs/race-1/sample.mp4",
        uri: `file://${sampleFile}`,
        sha256: "abc",
        bytes: 16,
        retentionClass: "final",
      }),
    );
    const r206 = await fetch(`${base}/v1/artifacts/race-1/sample.mp4`, {
      headers: { Range: "bytes=2-6" },
    });
    expect(r206.status).toBe(206);
    expect(r206.headers.get("content-range")).toBe("bytes 2-6/16");
    expect(await r206.text()).toBe("23456");

    const r416 = await fetch(`${base}/v1/artifacts/race-1/sample.mp4`, {
      headers: { Range: "bytes=999-1000" },
    });
    expect(r416.status).toBe(416);

    // Ensure sampleFile still intact
    expect(existsSync(sampleFile)).toBe(true);
  });
});
