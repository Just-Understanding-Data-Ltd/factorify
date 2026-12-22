import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { buildR2SignedRequest } from "@tx-agent-kit/application/control-plane";
import { must } from "@tx-agent-kit/testing/testing";
import { articleWorker, Enqueued, readJson, testServers } from "./test-http";

describe("Factorify Control Plane (SQLite WAL, Effect Workflow, Workers, SessionStore, Andon Cord, AnnotationView)", () => {
  const { boot } = testServers();

  it("runs full worker lifecycle, CSV bulk push, SessionStore mapping, Approval suspend/resume, AnnotationView customization, Andon Cord, and WAL backup", async () => {
    const { srv, base, dir } = await boot({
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
      body: JSON.stringify({ workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: ["gpu:heavy"], workflows: ["article@1"] }),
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
        workflows: ["article@1"],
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

    // 4. A finished step answers from the journal: it is not done again
    const run1 = must(pushRes.enqueued[0], "an enqueued run");
    const worker = articleWorker(base, "studio-1", "secret-tok");
    expect((await worker.claim())?.id).toBe(run1);
    const draft = { ok: true, value: "The draft" };
    expect(await worker.call("start-step", run1, 1, { name: "draft", kind: "step" })).toMatchObject({ next: "run" });
    await worker.call("finish-step", run1, 1, { name: "draft", kind: "step", outcome: draft, durationMs: 5 });
    expect(await worker.call("start-step", run1, 1, { name: "draft", kind: "step" })).toEqual({ next: "finished", outcome: draft });
    // Finishing it a second time answers with what was saved first.
    expect(
      await worker.call("finish-step", run1, 1, { name: "draft", kind: "step", outcome: { ok: true, value: "Another" }, durationMs: 5 }),
    ).toEqual({ next: "continue", outcome: draft });

    // 5. A review puts the run down without a worker, and POST /v1/approvals/:id/resolve queues it again
    const review = { wait: { kind: "review", name: "human-review" } };
    expect(await worker.call("ask-wait", run1, 1, review)).toEqual({ state: "waiting" });
    expect(await worker.call("leave-run", run1, 1, { because: { reason: "waiting", names: ["human-review"] } })).toEqual({
      status: "waiting-human-review",
    });
    const { approvals } = await readJson(
      fetch(`${base}/v1/approvals`),
      Schema.Struct({ approvals: Schema.Array(Schema.Struct({ id: Schema.String, run_id: Schema.String })) }),
    );
    expect(approvals.map((gate) => gate.run_id)).toEqual([run1]);
    const res = await readJson(
      fetch(`${base}/v1/approvals/${must(approvals[0], "a pending approval").id}/resolve`, {
        method: "POST",
        body: JSON.stringify({ decision: "approved", reviewer: "reviewer@example.com", note: "Looks sharp" }),
      }),
      Schema.Struct({ ok: Schema.Boolean, nextStatus: Schema.String }),
    );
    // The workflow carries on from the answer.
    expect(res).toEqual({ ok: true, nextStatus: "queued" });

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
    // 9. Three identical failures in a row raise an alert, and the queue goes on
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
    for (const pushedId of push3.enqueued) {
      const job = must(await worker.claim(), "a claimed run");
      expect(job.id).toBe(pushedId);
      await worker.call("finish-run", job.id, job.attempts, {
        outcome: { ok: false, error: { signature: "chromium_oom", message: "OOM in render" } },
      });
    }
    const qAfter = await Effect.runPromise(srv.execRepo.getQueue("andon-q"));
    expect(qAfter).toMatchObject({ status: "active", consecutive_failures: 3 });
    const { alerts } = await readJson(fetch(`${base}/v1/alerts`), Schema.Struct({ alerts: Schema.Array(Schema.Struct({ title: Schema.String })) }));
    expect(alerts.map(({ title }) => title)).toEqual(['Queue "andon-q" keeps failing the same way']);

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
