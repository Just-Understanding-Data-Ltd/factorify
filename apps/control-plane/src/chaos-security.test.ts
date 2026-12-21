import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { defaultFactorifyConfig } from "@tx-agent-kit/config";
import { Claimed, must, readJson, testServers } from "./test-http";

describe("Adversarial Round 2: Chaos, Security, Crash Recovery, Concurrency & Range 206", () => {
  const { boot, tempDir } = testServers();

  it("survives full server crash/restart preserving approval gates, durable activity journal, SessionStore, and custom AnnotationView", async () => {
    const dir = tempDir();
    const verticalsDir = resolve(process.cwd(), "verticals");

    const { srv: srv1, base: base1, close: close1 } = await boot({ dir, verticalsDir, workerBearerToken: "tok" });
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
    // Only a running run reaches an approval gate (INV-DUR-001): a worker claims it first.
    const auth = { Authorization: "Bearer tok" };
    await fetch(`${base1}/v1/workers/register`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ workerId: "w-crash", hostSlug: "w-crash", name: "w-crash", capabilities: ["render"] }),
    });
    const claimed = await readJson(
      fetch(`${base1}/v1/workers/w-crash/claim`, { method: "POST", headers: auth, body: "{}" }),
      Claimed,
    );
    expect(claimed.job?.id).toBe("crash-run-1");

    // Journal a paid activity + suspend on needs_human_approve + save SessionStore + custom AnnotationView
    let sideEffects = 0;
    await Effect.runPromise(
      srv1.workflow.runDurableActivity({
        runId: "crash-run-1",
        activityName: "elevenlabs-tts",
        idempotencyKey: "crash-run-1:tts",
        result: Schema.Struct({ cost: Schema.Number }),
        execute: Effect.sync(() => {
          sideEffects += 1;
          return { cost: 1500 };
        }),
      }),
    );
    const suspended = await Effect.runPromise(
      srv1.workflow.enterApprovalGate({
        runId: "crash-run-1",
        factoryId: "example-editorial",
        gateId: "human-review",
        gate: { mode: "needs_human_approve" },
        metrics: { rubricScore0to100: 82, blockerCount: 0, deterministicPassed: true },
      }),
    );
    expect(suspended.status).toBe("suspended");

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
    const { srv: srv2, base: base2 } = await boot({ dir, verticalsDir, workerBearerToken: "tok" });
    // Paid activity MUST replay from journal (zero double-execution!)
    const replayed = await Effect.runPromise(
      srv2.workflow.runDurableActivity({
        runId: "crash-run-1",
        activityName: "elevenlabs-tts",
        idempotencyKey: "crash-run-1:tts",
        result: Schema.Struct({ cost: Schema.Number }),
        execute: Effect.sync(() => {
          sideEffects += 1;
          return { cost: 9999 };
        }),
      }),
    );
    expect(replayed.replayed).toBe(true);
    expect(sideEffects).toBe(1);
    expect(replayed.value.cost).toBe(1500);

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
    const runAfter = await Effect.runPromise(srv2.execRepo.getRun("crash-run-1"));
    expect(runAfter?.current_stage).toBe("draft");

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

  it("enforces atomic single-winner concurrent claim, stale worker 90s reclaim, draining guard, path traversal 400, and Range 206/416", async () => {
    const { srv, base, dir } = await boot({ workerBearerToken: "secret" });
    const auth = { Authorization: "Bearer secret" };

    // Register 2 workers
    for (const id of ["w-alpha", "w-beta"]) {
      await fetch(`${base}/v1/workers/register`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ workerId: id, hostSlug: id, name: id, capabilities: ["render"] }),
      });
    }

    // Push exactly 1 run; race both workers concurrently to claim it
    await fetch(`${base}/v1/queues/race-q/push`, {
      method: "POST",
      body: JSON.stringify({
        factoryId: "example-editorial",
        items: [{ runId: "race-1", title: "Single Job", payloadJson: "{}" }],
      }),
    });
    const claims = await Promise.all(
      ["w-alpha", "w-beta"].map((id) =>
        readJson(fetch(`${base}/v1/workers/${id}/claim`, { method: "POST", headers: auth, body: "{}" }), Claimed),
      ),
    );
    const winners = claims.filter((c) => c.job !== null);
    expect(winners).toHaveLength(1);

    // Force winning worker stale (>90s ago) and trigger reclaim -> run returns to queued!
    const staleTs = new Date(Date.now() - 120_000).toISOString();
    await Effect.runPromise(srv.db.run(`UPDATE workers SET last_heartbeat_at = ?`, [staleTs]));
    const reclaimed = await Effect.runPromise(srv.execRepo.reclaimStaleWorkers({ ttlSec: 90, retry: defaultFactorifyConfig.retry, now: new Date() }));
    expect(reclaimed.reclaimedRuns).toBe(1);
    expect(reclaimed.offlineWorkers).toHaveLength(2);

    // Re-register w-beta, drain it, and prove draining worker cannot claim new jobs
    await fetch(`${base}/v1/workers/register`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ workerId: "w-beta", hostSlug: "b", name: "b", capabilities: ["render"] }),
    });
    await fetch(`${base}/v1/workers/w-beta/drain`, { method: "POST", headers: auth, body: "{}" });
    const drainClaim = await readJson(
      fetch(`${base}/v1/workers/w-beta/claim`, { method: "POST", headers: auth, body: "{}" }),
      Claimed,
    );
    expect(drainClaim.job).toBeNull();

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
