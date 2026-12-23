import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { must } from "@factorify/testing/testing";
import { articleWorker, Claimed, postJson, readJson, testServers } from "./test-http";

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const FAKE_MP4 = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");

describe("Sub-Workflows, Multimodal Agent Resume, config.toml & Provider Pacing", () => {
  const { boot } = testServers();

  it("bootstraps documented config.toml (spend caps OFF) and syncs newly created queues without spend cap", async () => {
    const { base, dir } = await boot();
    const cfgRes = await fetch(`${base}/v1/config`);
    expect(cfgRes.status).toBe(200);
    const cfgJson = await readJson(
      cfgRes,
      Schema.Struct({
        config: Schema.Struct({
          spend: Schema.Struct({ enforced: Schema.Boolean, perRunMaxMillicents: Schema.NullOr(Schema.Number) }),
          providerPacing: Schema.Struct({ enabled: Schema.Boolean }),
        }),
      }),
    );
    expect(cfgJson.config.spend.enforced).toBe(false);
    expect(cfgJson.config.spend.perRunMaxMillicents).toBeNull();
    expect(cfgJson.config.providerPacing.enabled).toBe(false);

    // Create a new queue -> no spend cap by default, persisted to SQLite & synced to config.toml
    const qRes = await postJson(`${base}/v1/queues`, { id: "video-render", kind: "resource", maxConcurrency: 2 });
    expect(qRes.status).toBe(201);
    const qJson = await readJson(
      qRes,
      Schema.Struct({
        queue: Schema.Struct({ id: Schema.String, spend_cap_millicents: Schema.NullOr(Schema.Number) }),
        configSynced: Schema.Boolean,
      }),
    );
    expect(qJson.queue.id).toBe("video-render");
    expect(qJson.queue.spend_cap_millicents).toBeNull();
    expect(qJson.configSynced).toBe(true);

    const tomlText = readFileSync(join(dir, "config.toml"), "utf8");
    expect(tomlText).toContain('id = "video-render"');
    expect(tomlText).toContain("enforced = false");
    expect(tomlText).toContain("no spend cap");
  });

  it("supports nested sub-workflows, multimodal uploads, security checks, and T3 resume vs fork", async () => {
    const { base } = await boot({ workerBearerToken: "test-worker-secret" });

    // Push two root runs
    const pushRes = await postJson(`${base}/v1/queues/default/push`, {
      factoryId: "example-editorial",
      items: [
        { runId: "run_root_1", title: "Root Workflow", payloadJson: '{"topic":"alpha"}' },
        { runId: "run_other_1", title: "Other Workflow", payloadJson: '{"topic":"beta"}' },
      ],
    });
    expect(pushRes.status).toBe(200);

    // worker-1 claims the root, so it can finish it below.
    const workerAuth = { Authorization: "Bearer test-worker-secret" };
    await postJson(`${base}/v1/workers/register`, { workerId: "worker-1", hostSlug: "studio", name: "Studio", capabilities: [], workflows: ["article@1"] }, workerAuth);
    const claimed = await readJson(postJson(`${base}/v1/workers/worker-1/claim`, {}, workerAuth), Claimed);
    expect(claimed.job).toMatchObject({ id: "run_root_1", attempts: 1 });

    // Spawn child & grandchild sub-workflows
    const childRes = await postJson(`${base}/v1/runs/run_root_1/children`, {
      parentStageId: "generate",
      factoryId: "example-editorial",
      runId: "run_child_1",
      title: "Scene 1 Sub-Workflow",
      payloadJson: '{"scene":1}',
    });
    expect(childRes.status).toBe(201);
    const childJson = await readJson(childRes, Schema.Struct({ depth: Schema.Number, rootRunId: Schema.String }));
    expect(childJson.depth).toBe(1);
    expect(childJson.rootRunId).toBe("run_root_1");

    const grandRes = await postJson(`${base}/v1/runs/run_child_1/children`, {
      parentStageId: "render",
      factoryId: "example-editorial",
      runId: "run_grand_1",
      title: "Clip 1A Grandchild",
      payloadJson: '{"clip":"1a"}',
    });
    expect(grandRes.status).toBe(201);

    // The attempt finishes, so the operator can resume the run below.
    const done = await postJson(`${base}/v1/workers/worker-1/complete`, { runId: "run_root_1", attempt: 1, stageId: "generate", ok: true, durationMs: 1300 }, workerAuth);
    expect(done.status).toBe(200);

    // Upload valid PNG & MP4 attachments
    const pngUp = await fetch(`${base}/v1/runs/run_root_1/attachments?filename=ref.png`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: PNG_1X1,
    });
    expect(pngUp.status).toBe(201);
    const pngJson = await readJson(
      pngUp,
      Schema.Struct({
        attachment: Schema.Struct({ artifactId: Schema.String, mediaUrl: Schema.String, mimeType: Schema.String }),
      }),
    );
    expect(pngJson.attachment.mimeType).toBe("image/png");

    const mp4Up = await fetch(`${base}/v1/runs/run_root_1/attachments?filename=clip.mp4`, {
      method: "POST",
      headers: { "Content-Type": "video/mp4" },
      body: FAKE_MP4,
    });
    expect(mp4Up.status).toBe(201);
    const mp4Json = await readJson(mp4Up, Schema.Struct({ attachment: Schema.Struct({ artifactId: Schema.String }) }));

    // Fetch uploaded PNG back via /v1/artifacts
    const pngFetch = await fetch(`${base}${pngJson.attachment.mediaUrl}`);
    expect(pngFetch.status).toBe(200);
    expect(pngFetch.headers.get("content-type")).toBe("image/png");

    // Reject spoofed MIME
    const spoofRes = await fetch(`${base}/v1/runs/run_root_1/attachments?filename=evil.png`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: Buffer.from("<script>alert(1)</script>"),
    });
    expect(spoofRes.status).toBe(400);

    // Reject cross-run attachment IDOR
    const idorRes = await postJson(`${base}/v1/runs/run_other_1/resume`, {
      mode: "resume",
      prompt: "steal attachment",
      attachmentIds: [pngJson.attachment.artifactId],
    });
    expect(idorRes.status).toBe(400);
    expect(await idorRes.text()).toContain(pngJson.attachment.artifactId);

    // Seed canonical <-> native session mapping
    const sessRes = await postJson(`${base}/v1/sessions`, {
      sessionId: "ses_canon_1",
      runId: "run_root_1",
      stageId: "generate",
      protocol: "claude-agent-rpc",
      providerId: "claude",
      nativeSessionId: "claude-uuid-999",
      status: "paused",
    }, { Authorization: "Bearer test-worker-secret" });
    expect(sessRes.status).toBe(200);

    // Multimodal Resume (preserves canonical + native session ID)
    const resumeRes = await postJson(`${base}/v1/runs/run_root_1/resume`, {
      mode: "resume",
      sessionId: "ses_canon_1",
      prompt: "Use the attached reference frame and clip pacing",
      attachmentIds: [pngJson.attachment.artifactId, mp4Json.attachment.artifactId],
    });
    expect(resumeRes.status).toBe(200);
    const resumeJson = await readJson(
      resumeRes,
      Schema.Struct({ sessionId: Schema.String, nativeSessionId: Schema.String, attachmentCount: Schema.Number }),
    );
    expect(resumeJson.sessionId).toBe("ses_canon_1");
    expect(resumeJson.nativeSessionId).toBe("claude-uuid-999");
    expect(resumeJson.attachmentCount).toBe(2);

    // Multimodal Fork (creates child canonical session linked to parent)
    const forkRes = await postJson(`${base}/v1/runs/run_root_1/resume`, {
      mode: "fork",
      sessionId: "ses_canon_1",
      forkFromTurn: 0,
      prompt: "Try an alternate hook from turn 0",
    });
    expect(forkRes.status).toBe(200);
    const forkJson = await readJson(
      forkRes,
      Schema.Struct({ sessionId: Schema.String, parentSessionId: Schema.String, mode: Schema.String }),
    );
    expect(forkJson.mode).toBe("fork");
    expect(forkJson.parentSessionId).toBe("ses_canon_1");
    expect(forkJson.sessionId).not.toBe("ses_canon_1");

    // Forked session lineage messages include turn 0 from parent + turn 1 from fork
    const msgsRes = await fetch(
      `${base}/v1/runs/run_root_1/messages?sessionId=${encodeURIComponent(forkJson.sessionId)}`,
    );
    expect(msgsRes.status).toBe(200);
    const msgsJson = await readJson(
      msgsRes,
      Schema.Struct({ messages: Schema.Array(Schema.Struct({ content_text: Schema.String })) }),
    );
    expect(msgsJson.messages.length).toBe(2);
    expect(msgsJson.messages[0]?.content_text).toContain("reference frame");
    expect(msgsJson.messages[1]?.content_text).toContain("alternate hook");

    // Hierarchy endpoint returns full tree, breadcrumb, activities, events
    const hierRoot = await fetch(`${base}/v1/runs/run_root_1/hierarchy`);
    expect(hierRoot.status).toBe(200);
    const hrJson = await readJson(
      hierRoot,
      Schema.Struct({
        childrenTree: Schema.Array(
          Schema.Struct({ id: Schema.String, children: Schema.Array(Schema.Struct({ id: Schema.String })) }),
        ),
        activities: Schema.Array(Schema.JsonObject),
      }),
    );
    expect(hrJson.childrenTree[0]?.id).toBe("run_child_1");
    expect(hrJson.childrenTree[0]?.children[0]?.id).toBe("run_grand_1");
    expect(hrJson.activities.length).toBeGreaterThanOrEqual(2);

    const hierGrand = await fetch(`${base}/v1/runs/run_grand_1/hierarchy`);
    expect(hierGrand.status).toBe(200);
    const hgJson = await readJson(hierGrand, Schema.Struct({ breadcrumb: Schema.Array(Schema.Struct({ id: Schema.String })) }));
    expect(hgJson.breadcrumb.map((b) => b.id)).toEqual(["run_root_1", "run_child_1", "run_grand_1"]);

    // T3-style live streaming items (delta append + tool call + context compaction)
    const st1 = await postJson(`${base}/v1/runs/run_root_1/stream-events`, {
      itemId: "itm_msg_1",
      sessionId: "ses_canon_1",
      stageId: "generate",
      protocol: "claude-agent-rpc",
      itemType: "message_delta",
      status: "inProgress",
      detailText: "Analyzing ",
      usedTokens: 64000,
      maxTokens: 200000,
    }, { Authorization: "Bearer test-worker-secret" });
    expect(st1.status).toBe(200);
    const st2 = await postJson(`${base}/v1/runs/run_root_1/stream-events`, {
      itemId: "itm_msg_1",
      sessionId: "ses_canon_1",
      stageId: "generate",
      itemType: "message_delta",
      status: "completed",
      detailText: "hook pacing.",
      appendDelta: true,
    }, { Authorization: "Bearer test-worker-secret" });
    expect(st2.status).toBe(200);
    const st2Json = await readJson(st2, Schema.Struct({ item: Schema.Struct({ detail_text: Schema.String }) }));
    expect(st2Json.item.detail_text).toBe("Analyzing hook pacing.");

    const cmpRes = await postJson(`${base}/v1/runs/run_root_1/compact`, { sessionId: "ses_canon_1", stageId: "generate" });
    expect(cmpRes.status).toBe(200);
    const cmpJson = await readJson(cmpRes, Schema.Struct({ beforeTokens: Schema.Number, afterTokens: Schema.Number }));
    expect(cmpJson.beforeTokens).toBe(64000);
    expect(cmpJson.afterTokens).toBeLessThan(64000);

    // Provider quota pacing endpoints
    const pqPost = await postJson(`${base}/v1/bandits/provider-quotas`, {
      providerId: "claude",
      weeklyRemainingPct: 80,
      weeklyResetAt: "2026-12-28T00:00:00Z",
    });
    expect(pqPost.status).toBe(200);
    const pqGet = await fetch(`${base}/v1/bandits/provider-quotas`);
    expect(pqGet.status).toBe(200);
    const pqJson = await readJson(pqGet, Schema.Struct({ quotas: Schema.Array(Schema.Struct({ provider_id: Schema.String })) }));
    expect(pqJson.quotas[0]?.provider_id).toBe("claude");
  });

  it("answers a workflow's review with a human_approval signal: the waiter, the gate and the run move together", async () => {
    const { srv, base } = await boot();
    const post = (path: string, body: object) => fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body) });
    await post("/v1/queues/q/push", { factoryId: "example-editorial", items: [{ runId: "r1", title: "Review me", payloadJson: "{}" }] });
    const worker = articleWorker(base, "w1");
    await worker.register();
    await worker.claim();
    await worker.call("ask-wait", "r1", 1, { wait: { kind: "review", name: "final-review" } });
    await worker.call("leave-run", "r1", 1, { because: { reason: "waiting", names: ["final-review"] } });

    const [gate] = await Effect.runPromise(srv.workflow.listPendingApprovals());
    const approvalId = must(gate, "a pending approval").id;
    const waiter = (await Effect.runPromise(srv.workflow.listSignalsForRun("r1"))).find((s) => s.signal_name === "human_approval:final-review");
    expect(waiter).toMatchObject({ status: "waiting", approval_id: approvalId });

    const sent = await Effect.runPromise(
      srv.workflow.sendSignal({
        runId: "r1",
        signalName: "human_approval",
        payloadJson: JSON.stringify({ decision: "approved", reviewer: "reviewer-1", note: "Looks crisp" }),
      }),
    );
    // The review is answered, and the workflow carries on from there.
    expect(sent).toMatchObject({ matchedWaiter: true, resolvedApprovalId: approvalId, nextRunStatus: "queued" });
    expect(await Effect.runPromise(srv.execRepo.getRun("r1"))).toMatchObject({ status: "queued", human_verdict: "good" });
    expect(await Effect.runPromise(srv.workflow.listPendingApprovals())).toEqual([]);
    expect(await worker.claim()).toMatchObject({ id: "r1", attempts: 2 });
    expect(await worker.call("open-run", "r1", 2)).toMatchObject({
      finished: [{ name: "final-review", outcome: { ok: true, value: { by: "reviewer-1", note: "Looks crisp", automatic: false } } }],
    });
  });
});
