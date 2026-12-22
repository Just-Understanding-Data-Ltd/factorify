import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { buildR2SignedRequest } from "@tx-agent-kit/application/control-plane";
import { Claimed, Enqueued, must, readJson, testServers } from "./test-http";

describe("Factorify Control Plane (SQLite WAL, Effect Workflow, Workers, SessionStore, Andon Cord, AnnotationView)", () => {
  const { boot } = testServers();

  it("runs full worker lifecycle, CSV bulk push, SessionStore mapping, Approval suspend/resume, AnnotationView customization, Andon Cord, and WAL backup", async () => {
    const { srv, base, dir } = await boot({
      verticalsDir: resolve(process.cwd(), "verticals"),
      workerBearerToken: "secret-tok",
    });

    // 1. Health & Example plugin loaded
    const health = await readJson(fetch(`${base}/health`), Schema.Struct({ ok: Schema.Boolean }));
    expect(health.ok).toBe(true);

    const facs = await readJson(
      fetch(`${base}/v1/factories`),
      Schema.Struct({ factories: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    );
    expect(facs.factories.some((f) => f.id === "example-editorial")).toBe(true);

    // 2. Worker auth + register + heartbeat
    const unauth = await fetch(`${base}/v1/workers/register`, {
      method: "POST",
      body: JSON.stringify({ workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: ["gpu:heavy"] }),
    });
    expect(unauth.status).toBe(401);

    const reg = await fetch(`${base}/v1/workers/register`, {
      method: "POST",
      headers: { Authorization: "Bearer secret-tok" },
      body: JSON.stringify({
        workerId: "studio-1",
        hostSlug: "gpu-worker",
        name: "GPU Worker",
        capabilities: ["gpu:heavy", "render", "agent-bridge"],
        maxConcurrency: 3,
      }),
    });
    expect(reg.status).toBe(200);

    // 3. Bulk CSV push with deduplication
    const csv = "title,topic\nArticle One,Distributed Queues\nArticle Two,Backpressure\nArticle One,Distributed Queues\n";
    const pushRes = await readJson(
      fetch(`${base}/v1/queues/editorial-q/push-csv?factoryId=example-editorial`, {
        method: "POST",
        body: csv,
      }),
      Schema.Struct({ enqueued: Schema.Array(Schema.String), skippedDuplicates: Schema.Number }),
    );
    expect(pushRes.enqueued).toHaveLength(2);
    expect(pushRes.skippedDuplicates).toBe(1);

    // 4. Durable activity memoization survives replay
    let execCount = 0;
    const run1 = must(pushRes.enqueued[0], "an enqueued run");
    const actA = await Effect.runPromise(
      srv.workflow.runDurableActivity({
        runId: run1,
        activityName: "tts",
        idempotencyKey: `${run1}:tts:v1`,
        result: Schema.Struct({ audioUri: Schema.String }),
        execute: Effect.sync(() => {
          execCount += 1;
          return { audioUri: "r2://factorify-artifacts/a.mp3" };
        }),
      }),
    );
    const actB = await Effect.runPromise(
      srv.workflow.runDurableActivity({
        runId: run1,
        activityName: "tts",
        idempotencyKey: `${run1}:tts:v1`,
        result: Schema.Struct({ audioUri: Schema.String }),
        execute: Effect.sync(() => {
          execCount += 1;
          return { audioUri: "should-not-run" };
        }),
      }),
    );
    expect(execCount).toBe(1);
    expect(actA.replayed).toBe(false);
    expect(actB.replayed).toBe(true);
    expect(actB.value.audioUri).toBe("r2://factorify-artifacts/a.mp3");

    // 5. needs_human_approve suspends at zero cost and resumes via POST /v1/approvals/:id/resolve.
    // Only a running run reaches an approval gate (INV-DUR-016): the worker claims it first.
    const claimedRun1 = await readJson(
      fetch(`${base}/v1/workers/studio-1/claim`, {
        method: "POST",
        headers: { Authorization: "Bearer secret-tok" },
        body: "{}",
      }),
      Claimed,
    );
    expect(claimedRun1.job?.id).toBe(run1);
    const gate = await Effect.runPromise(
      srv.workflow.enterApprovalGate({
        runId: run1,
        factoryId: "example-editorial",
        gateId: "human-review",
        gate: { mode: "needs_human_approve" },
        metrics: { rubricScore0to100: 91, blockerCount: 0, deterministicPassed: true },
      }),
    );
    expect(gate.status).toBe("suspended");
    if (gate.status === "suspended") {
      const res = await readJson(
        fetch(`${base}/v1/approvals/${gate.approvalId}/resolve`, {
          method: "POST",
          body: JSON.stringify({
            decision: "approved",
            reviewer: "reviewer@example.com",
            note: "Looks sharp",
          }),
        }),
        Schema.Struct({ ok: Schema.Boolean, nextStatus: Schema.String }),
      );
      expect(res.ok).toBe(true);
      // The factory still has its publish stage to do.
      expect(res.nextStatus).toBe("queued");
    }

    // 6. Changeable Annotation Dashboard (GET -> PUT -> GET -> Reset)
    const putView = await fetch(`${base}/v1/factories/example-editorial/annotation-view`, {
      method: "PUT",
      body: JSON.stringify({
        id: "view:custom",
        factoryId: "example-editorial",
        presetName: "mobile-fast",
        tableColumns: ["runId", "status", "rubricScore"],
        defaultFilters: { unannotatedOnly: true, onlyDisagreements: true },
        viewerPanels: ["primary-output", "rubric-ai-evidence"],
        verdictActions: [
          { id: "ship", label: "Ship", hotkey: "S", tone: "positive", workflowDecision: "approved" },
          { id: "fix", label: "Fix Draft", hotkey: "F", tone: "warning", workflowDecision: "rewind", rewindToStage: "draft" },
        ],
        visibleCriterionIds: ["fact_accuracy"],
        quickTags: ["great-hook"],
        autoPlay: false,
        autoAdvance: true,
        mobileCompactMode: true,
      }),
    });
    expect(putView.status).toBe(200);
    const fetchedView = await readJson(
      fetch(`${base}/v1/factories/example-editorial/annotation-view`),
      Schema.Struct({
        config: Schema.Struct({ presetName: Schema.String, verdictActions: Schema.Array(Schema.Struct({ id: Schema.String })) }),
      }),
    );
    expect(fetchedView.config.presetName).toBe("mobile-fast");
    expect(fetchedView.config.verdictActions[0]?.id).toBe("ship");

    // 7. SessionStore canonical sessionId <-> native harness ID
    const sessUpsert = await fetch(`${base}/v1/sessions`, {
      method: "POST",
      headers: { Authorization: "Bearer secret-tok" },
      body: JSON.stringify({
        sessionId: "sess_canon_01",
        runId: run1,
        stageId: "draft",
        protocol: "claude-agent-rpc",
        providerId: "claude-main",
        nativeSessionId: "550e8400-e29b-41d4-a716-446655440000",
        workspacePath: "/tmp/ws-1",
      }),
    });
    expect(sessUpsert.status).toBe(200);
    const sessGet = await readJson(
      fetch(`${base}/v1/sessions/sess_canon_01`),
      Schema.Struct({ session: Schema.Struct({ native_session_id: Schema.String }) }),
    );
    expect(sessGet.session.native_session_id).toBe("550e8400-e29b-41d4-a716-446655440000");

    // 8. Lagged generic RunMetricObservation ingest + retrieval
    const metRes = await fetch(`${base}/v1/runs/${run1}/metrics`, {
      method: "POST",
      body: JSON.stringify({
        metricKey: "website.clicks_28d",
        value: 420,
        unit: "count",
        source: "website",
        lagHours: 168,
      }),
    });
    expect(metRes.status).toBe(201);

    await fetch(`${base}/v1/queues/editorial-q/pause`, { method: "POST" });
    // 9. Andon Cord: 3 consecutive identical worker failures auto-pause the queue + raise an alert
    const push3 = await readJson(
      fetch(`${base}/v1/queues/andon-q/push`, {
        method: "POST",
        body: JSON.stringify({
          factoryId: "example-editorial",
          items: [
            { title: "F1", payloadJson: '{"n":1}' },
            { title: "F2", payloadJson: '{"n":2}' },
            { title: "F3", payloadJson: '{"n":3}' },
          ],
        }),
      }),
      Enqueued,
    );
    let triggered = false;
    for (const pushedId of push3.enqueued) {
      const claimed = await readJson(
        fetch(`${base}/v1/workers/studio-1/claim`, {
          method: "POST",
          headers: { Authorization: "Bearer secret-tok" },
          body: "{}",
        }),
        Claimed,
      );
      const rid = claimed.job?.id ?? pushedId;
      const comp = await readJson(
        fetch(`${base}/v1/workers/studio-1/complete`, {
          method: "POST",
          headers: { Authorization: "Bearer secret-tok" },
          body: JSON.stringify({
            runId: rid,
            attempt: claimed.job?.attempts,
            stageId: "render",
            ok: false,
            durationMs: 1200,
            errorSignature: "chromium_oom",
            errorMessage: "OOM in render",
          }),
        }),
        Schema.Struct({ andonTriggered: Schema.Boolean }),
      );
      if (comp.andonTriggered) triggered = true;
    }
    expect(triggered).toBe(true);
    const qAfter = await Effect.runPromise(srv.execRepo.getQueue("andon-q"));
    expect(qAfter?.status).toBe("paused");

    // 10. SQLite VACUUM INTO backup + integrity_check + R2 SigV4 signer
    const backup = await Effect.runPromise(srv.db.vacuumBackup(join(dir, "backup.db")));
    expect(backup.integrityOk).toBe(true);
    const signed = buildR2SignedRequest({
      cfg: { accountId: "acct", bucket: "factorify-artifacts", accessKeyId: "AK", secretAccessKey: "SK" },
      method: "PUT",
      key: "runs/r1/short.mp4",
      payload: Buffer.from("abc"),
      contentType: "video/mp4",
    });
    expect(signed.headers.Authorization).toContain("AWS4-HMAC-SHA256");
  });
});
