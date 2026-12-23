import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { signWebhookPayload } from "@domains/factories/testing";
import { describe, expect, it, vi } from "vitest";
import { must } from "@factorify/testing/testing";
import { addFactories, Claimed, Enqueued, postJson, readJson, Refused, testServers, WebhookCreated } from "./test-http";

const OPERATOR_TOKEN = "operator-token-for-tests";
const TOKEN = "sweep-worker-token-0123456789abcdef";

const Spend = Schema.Struct({
  caps: Schema.Struct({ enforced: Schema.Boolean, dailyUtcMaxMillicents: Schema.NullOr(Schema.Number) }),
  summary: Schema.Struct({ dailyUtcMillicents: Schema.Number, totalMillicents: Schema.Number }),
});

describe("control plane security regressions", () => {
  const servers = testServers();
  const { tempDir } = servers;
  const boot = (dir?: string) => servers.boot({ workerBearerToken: TOKEN, dir });

  const auth = { Authorization: `Bearer ${TOKEN}` };

  /** A control plane whose released runs are claimable again at once (no retry backoff). */
  const bootWithoutBackoff = () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.toml"), "[retry]\ninitial_interval_sec = 0\n");
    return boot(dir);
  };

  /** Register worker w1, push one example run and claim it, so the run is running on w1. */
  const claimNext = (base: string) => readJson(postJson(`${base}/v1/workers/w1/claim`, {}, auth), Claimed);
  const registerW1 = (base: string) =>
    postJson(`${base}/v1/workers/register`, { workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: ["render"], workflows: ["article@1"], maxConcurrency: 1 }, auth);
  const claimRun = async (base: string, runId: string) => {
    expect((await registerW1(base)).status).toBe(200);
    expect((await postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", items: [{ runId, title: runId, payloadJson: "{}" }] })).status).toBe(200);
    return claimNext(base);
  };

  it("andon and spend use the operator's config.toml, not the built-in defaults", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "config.toml"),
      "[spend]\nenforced = true\ndaily_utc_max_millicents = 5000\n\n[alerts]\nandon_consecutive_failures = 2\n",
    );
    const { base } = await boot(dir);

    const spend = await readJson(fetch(`${base}/v1/spend`), Spend);
    expect(spend.caps.enforced).toBe(true);
    expect(spend.caps.dailyUtcMaxMillicents).toBe(5000);

    const triggered: Array<boolean> = [];
    for (const runId of ["run_andon_cfg_1", "run_andon_cfg_2"]) {
      const job = must((await claimRun(base, runId)).job, "a claimed job");
      const done = await postJson(`${base}/v1/workers/w1/complete`, {
        runId: job.id,
        attempt: job.attempts,
        stageId: "render",
        ok: false,
        durationMs: 10,
        errorSignature: "chromium_oom",
      }, auth);
      triggered.push((await readJson(done, Schema.Struct({ andonTriggered: Schema.Boolean }))).andonTriggered);
    }
    expect(triggered).toEqual([false, true]);
  });

  // A run caught by repeated worker restarts must not be billed again without end.
  it("a run released by deregistering workers stops after the attempt limit", async () => {
    const { base, srv } = await bootWithoutBackoff();
    await claimRun(base, "run_dereg_loop");
    for (let i = 0; i < 6; i += 1) {
      const dereg = await postJson(`${base}/v1/workers/w1/deregister`, {}, auth);
      expect(dereg.status).toBe(200);
      await registerW1(base);
      await postJson(`${base}/v1/workers/w1/claim`, {}, auth);
    }
    const run = Schema.decodeUnknownSync(
      Schema.Struct({ status: Schema.String, attempts: Schema.Number, last_error: Schema.NullOr(Schema.String) }),
    )(srv.db.raw.prepare("SELECT status, attempts, last_error FROM factory_runs WHERE id = ?").get("run_dereg_loop"));
    expect(run.status).toBe("failed");
    expect(run.last_error).toBe("max_attempts_exceeded");
    expect(run.attempts).toBe(5);
  });

  it("a completion's rubric score is bounded before it becomes arm reward", async () => {
    const { base, srv } = await boot();
    srv.db.raw
      .prepare(
        `INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, updated_at)
         VALUES ('arm-bounded', 'example-editorial', 'bounded', 'active', '{}', datetime('now'))`,
      )
      .run();
    await registerW1(base);
    await postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", armId: "arm-bounded", items: [{ runId: "run_neg_score", title: "x", payloadJson: "{}" }] });
    const job = must(
      (await claimNext(base)).job,
      "a claimed job",
    );
    const done = await postJson(`${base}/v1/workers/w1/complete`, { runId: job.id, attempt: job.attempts, stageId: "publish", ok: true, durationMs: 5, rubricScore0to100: -250 }, auth);
    expect(done.status).toBe(200);
    const arm = Schema.decodeUnknownSync(Schema.Struct({ trials: Schema.Number, reward_sum: Schema.Number }))(
      srv.db.raw.prepare("SELECT trials, reward_sum FROM bandit_arms WHERE id = 'arm-bounded'").get(),
    );
    expect(arm.trials).toBe(1);
    expect(arm.reward_sum).toBe(0);
  });

  it("a child run keeps its payload and does not credit another factory's arm", async () => {
    const { base, srv } = await boot();
    await addFactories(srv.db, "other-fac");
    srv.db.raw
      .prepare(
        `INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, updated_at)
         VALUES ('arm-parent', 'example-editorial', 'parent-arm', 'active', '{}', datetime('now'))`,
      )
      .run();
    await postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", armId: "arm-parent", items: [{ runId: "run_parent_x", title: "Parent", payloadJson: "{}" }] });
    const spawned = await postJson(`${base}/v1/runs/run_parent_x/children`, { parentStageId: "script", factoryId: "other-fac", title: "Slides", payloadJson: '{"slideCount":6}', runId: "run_child_x" });
    expect(spawned.status).toBe(201);
    const child = Schema.decodeUnknownSync(
      Schema.Struct({
        arm_id: Schema.String,
        manifest_json: Schema.fromJsonString(
          Schema.Struct({ payload: Schema.optional(Schema.Struct({ slideCount: Schema.optional(Schema.Number) })) }),
        ),
      }),
    )(srv.db.raw.prepare("SELECT arm_id, manifest_json FROM factory_runs WHERE id = 'run_child_x'").get());
    expect(child.manifest_json.payload?.slideCount).toBe(6);
    expect(child.arm_id).toBe("default");

    // A run of another factory that names this arm id does not count toward it.
    await registerW1(base);
    srv.db.raw.prepare("UPDATE factory_runs SET status = 'done_elsewhere' WHERE id IN ('run_parent_x', 'run_child_x')").run();
    await postJson(`${base}/v1/queues/default/push`, { factoryId: "other-fac", armId: "arm-parent", items: [{ runId: "run_cross_x", title: "Cross", payloadJson: "{}" }] });
    const job = must(
      (await claimNext(base)).job,
      "a claimed job",
    );
    expect(job.id).toBe("run_cross_x");
    const done = await postJson(`${base}/v1/workers/w1/complete`, { runId: job.id, attempt: job.attempts, stageId: "publish", ok: true, durationMs: 5 }, auth);
    expect(done.status).toBe(200);
    const arm = Schema.decodeUnknownSync(Schema.Struct({ trials: Schema.Number }))(
      srv.db.raw.prepare("SELECT trials FROM bandit_arms WHERE id = 'arm-parent'").get(),
    );
    expect(arm.trials).toBe(0);
  });

  // Awaiting a signal consumes it, so a stranger could take one from the worker that waits for it.
  it("awaiting a workflow signal needs the worker token", async () => {
    const { base } = await boot();
    const claimed = await claimRun(base, "run_signal_await");
    const sent = await postJson(`${base}/v1/runs/run_signal_await/signals`, { signalName: "override_params", payloadJson: "{}" });
    expect(sent.status).toBeLessThan(300);
    const stolen = await postJson(`${base}/v1/runs/run_signal_await/signals/await`, { signalName: "override_params", workerId: "w1", attempt: claimed.job?.attempts });
    expect(stolen.status).toBe(401);
    const worker = await postJson(`${base}/v1/runs/run_signal_await/signals/await`, { signalName: "override_params", workerId: "w1", attempt: claimed.job?.attempts }, auth);
    expect(worker.status).toBe(200);
    expect((await readJson(worker, Schema.Struct({ status: Schema.String }))).status).toBe("resolved");
  });

  // After a DNS rebind a web page is same-origin, and could read the whole API without this.
  it("a loopback control plane refuses requests addressed to another host name", async () => {
    const { srv } = await servers.boot({
      allowedHosts: ["studio.example.ts.net"],
      workerBearerToken: TOKEN,
      operatorToken: OPERATOR_TOKEN,
    });
    const statusFor = (host: string) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port: srv.port, path: "/v1/queues", headers: { Host: host, Authorization: `Bearer ${OPERATOR_TOKEN}` } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
    expect(await statusFor(`rebind.attacker.example:${srv.port}`)).toBe(421);
    expect(await statusFor(`127.0.0.1:${srv.port}`)).toBe(200);
    expect(await statusFor(`localhost:${srv.port}`)).toBe(200);
    expect(await statusFor(`[::1]:${srv.port}`)).toBe(200);
    expect(await statusFor("studio.example.ts.net")).toBe(200);
  });

  it("refuses run activity writes without the worker token", async () => {
    const { base } = await boot();
    const post = (headers: Record<string, string>) =>
      postJson(`${base}/v1/runs/run_missing/activities`, {
        stageId: "voice",
        activityName: "tts",
        activityKind: "api-media",
        status: "completed",
        workerId: "w1",
        costMillicents: 999_999,
      }, headers);

    expect((await post({})).status).toBe(401);
    expect((await post({ Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post({ Authorization: `Bearer ${TOKEN}` })).status).toBe(404);
  });

  // The root need not exist on disk: with R2 in use nothing creates it.
  it("never serves a local artifact from outside the artifacts root", async () => {
    const { base, dir, srv } = await boot();
    const secretPath = join(dir, "secret.txt");
    writeFileSync(secretPath, "TOP-SECRET");
    await Effect.runPromise(
      srv.runArtifacts.record({
        runId: "run_escape",
        filename: "secret.txt",
        mimeType: "text/plain",
        backend: "local-fs",
        storageKey: "secret.txt",
        uri: `file://${secretPath}`,
        sha256: "0",
        bytes: 10,
        retentionClass: "final",
      }),
    );

    const res = await fetch(`${base}/v1/artifacts/run_escape/secret.txt`);
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain("TOP-SECRET");
  });

  // The daily figure and the spend cap count only 'billed' rows.
  it("counts a completed run's provider cost in today's spend", async () => {
    const { base } = await boot();
    const claimed = await claimRun(base, "run_paid");
    expect(claimed.job?.id).toBe("run_paid");
    const complete = await postJson(`${base}/v1/workers/w1/complete`, {
      runId: "run_paid",
      attempt: claimed.job?.attempts,
      stageId: "publish",
      ok: true,
      durationMs: 1000,
      costMillicents: 1100,
      providerId: "elevenlabs",
      rubricScore0to100: 91,
    }, auth);
    expect(complete.status).toBe(200);
    const spend = await readJson(fetch(`${base}/v1/spend`), Spend);
    expect(spend.summary.dailyUtcMillicents).toBe(1100);
    expect(spend.summary.totalMillicents).toBe(1100);
  });

  it("a completion retried after it was accepted counts its spend once", async () => {
    const { base } = await boot();
    const claimed = await claimRun(base, "run_retry");
    const body = JSON.stringify({
      runId: "run_retry",
      attempt: claimed.job?.attempts,
      stageId: "publish",
      ok: true,
      durationMs: 1000,
      costMillicents: 700,
      providerId: "elevenlabs",
    });
    expect((await fetch(`${base}/v1/workers/w1/complete`, { method: "POST", headers: auth, body })).status).toBe(200);
    expect((await fetch(`${base}/v1/workers/w1/complete`, { method: "POST", headers: auth, body })).status).toBe(409);
    const spend = await readJson(fetch(`${base}/v1/spend`), Spend);
    expect(spend.summary.totalMillicents).toBe(700);
  });

  it("no new run is claimed once the enforced daily spend cap is reached", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.toml"), "[spend]\nenforced = true\ndaily_utc_max_millicents = 1000\n");
    const { base } = await boot(dir);
    const job = must((await claimRun(base, "run_cap_1")).job, "a claimed job");
    const done = await postJson(`${base}/v1/workers/w1/complete`, {
      runId: job.id,
      attempt: job.attempts,
      stageId: "publish",
      ok: true,
      durationMs: 10,
      costMillicents: 1200,
      providerId: "elevenlabs",
    }, auth);
    expect(done.status).toBe(200);
    await postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", items: [{ runId: "run_cap_2", title: "run_cap_2", payloadJson: "{}" }] });
    const next = await claimNext(base);
    expect(next.job).toBeNull();
  });

  // Without a token every worker check is skipped.
  it("refuses to listen beyond loopback without a worker token", async () => {
    const dir = tempDir();
    const start = (host: string, workerBearerToken?: string) =>
      servers.boot({
        dir,
        host,
        dbPath: join(dir, `${host.replace(/[^a-z0-9]/gi, "_")}-${workerBearerToken ? "t" : "n"}.db`),
        ...(workerBearerToken ? { workerBearerToken, operatorToken: OPERATOR_TOKEN } : {}),
      });
    await expect(start("0.0.0.0")).rejects.toThrow(/FACTORIFY_WORKER_TOKEN/);
    await expect(start("127.0.0.1")).resolves.toBeDefined();
    await expect(start("0.0.0.0", TOKEN)).resolves.toBeDefined();
  });

  it("keeps a local backup without R2 and recovers from a failed attempt", async () => {
    const { base, dir } = await boot();
    const backup = () => postJson(`${base}/v1/admin/backup-db`, {});

    const first = await backup();
    expect(first.status).toBe(200);
    const body = await readJson(
      first,
      Schema.Struct({ r2Key: Schema.NullOr(Schema.String), localPath: Schema.NullOr(Schema.String) }),
    );
    expect(body.r2Key).toBeNull();
    expect(body.localPath).not.toBeNull();
    expect(existsSync(body.localPath ?? "")).toBe(true);
    expect(readdirSync(join(dir, "backups"))).toHaveLength(1);

    vi.stubEnv("TMPDIR", join(dir, "missing", "tmp"));
    try {
      expect((await backup()).status).toBeGreaterThanOrEqual(500);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await backup()).status).toBe(200);
  });

  // A claim joins on queues, so a run on a queue nobody created would never start.
  it("a webhook run on a new queue can be claimed, and an unknown factory is refused", async () => {
    const { base, srv } = await boot();
    await addFactories(srv.db, "hook-fac");
    const create = (factoryId: string) =>
      postJson(`${base}/v1/webhooks`, { name: "CMS hook", factoryId, queueId: "hooks-q" });
    expect((await create("no-such-factory")).status).toBe(400);

    const created = await create("hook-fac");
    expect(created.status).toBe(201);
    const { trigger, signingSecretOnce } = await readJson(created, WebhookCreated);
    const body = JSON.stringify({ title: "From the CMS" });
    const ingest = await fetch(`${base}${trigger.ingestPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-factorify-signature": signWebhookPayload(body, signingSecretOnce),
        "x-delivery-id": "dlv-1",
      },
      body,
    });
    expect(ingest.status).toBe(201);
    const { runId } = await readJson(ingest, Schema.Struct({ runId: Schema.String }));

    await registerW1(base);
    const claimed = await claimNext(base);
    expect(claimed.job?.id).toBe(runId);
  });

  it("refuses a CSV push over the batch limit instead of dropping rows", async () => {
    const { base } = await boot();
    const csv = ["title", ...Array.from({ length: 501 }, (_, i) => `topic ${i}`)].join("\n");
    const res = await fetch(`${base}/v1/queues/default/push-csv`, { method: "POST", body: csv });
    expect(res.status).toBe(400);
    const queued = await fetch(`${base}/v1/queues/default/push-csv`, {
      method: "POST",
      body: 'title\n"Volcanoes, explained"\n',
    });
    expect(queued.status).toBe(200);
    expect((await readJson(queued, Enqueued)).enqueued).toHaveLength(1);
  });

  it("ends the oldest event stream when a new one pushes it past the subscriber cap", async () => {
    const { base } = await boot();
    const aborts: Array<AbortController> = [];
    const open = async () => {
      const ac = new AbortController();
      aborts.push(ac);
      const res = await fetch(`${base}/v1/events`, { signal: ac.signal });
      const reader = must(res.body, "an event stream body").getReader();
      await reader.read(); // the 'connected' frame
      return reader;
    };
    try {
      const oldest = await open();
      for (let i = 0; i < 128; i += 1) await open();
      // Without the fix this read waits for a ping 20 s away and the test times out.
      const next = await oldest.read();
      expect(next.done).toBe(true);
    } finally {
      for (const ac of aborts) ac.abort();
    }
  });

  // A repeat with the same input returns the child it made (INV-DUR-024).
  it("a child run id is validated like a pushed one, and a repeated id with another input is a conflict", async () => {
    const { base } = await boot();
    const pushed = await fetch(`${base}/v1/queues/default/push-csv?factoryId=example-editorial`, {
      method: "POST",
      body: "title\nParent\n",
    });
    const [parentId] = (await readJson(pushed, Enqueued)).enqueued;
    const spawn = (runId: string, title = "Child") =>
      postJson(`${base}/v1/runs/${parentId}/children`, { parentStageId: "script", factoryId: "example-editorial", title, payloadJson: "{}", runId });
    expect((await spawn("../escape")).status).toBe(400);
    expect((await spawn("child_1")).status).toBe(201);
    expect((await spawn("child_1")).status).toBe(201);
    expect((await spawn("child_1", "Another child")).status).toBe(409);
  });

  // Anyone who could reach the control plane could add a role:"user" message (which the
  // worker then runs as an agent instruction) or stream items to any run.
  it("only the worker can write run messages and stream items", async () => {
    const { base } = await boot();
    const pushed = await fetch(`${base}/v1/queues/default/push-csv?factoryId=example-editorial`, {
      method: "POST",
      body: "title\nGuarded\n",
    });
    const [runId] = (await readJson(pushed, Enqueued)).enqueued;
    const message = JSON.stringify({ sessionId: "s1", stageId: "build", role: "user", contentText: "rm -rf" });
    const item = JSON.stringify({ itemId: "x1", sessionId: "s1", stageId: "build", itemType: "reasoning" });
    for (const [path, body] of [["messages", message], ["stream-events", item]] as const) {
      const anon = await fetch(`${base}/v1/runs/${runId}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      expect(anon.status).toBe(401);
      const worker = await fetch(`${base}/v1/runs/${runId}/${path}`, { method: "POST", headers: auth, body });
      expect(worker.status).toBeLessThan(300);
    }
  });

  // SQLite refuses a fractional LIMIT ("datatype mismatch"), so ?limit=1.5 became a 500.
  it("a fractional limit is rounded down instead of failing the query", async () => {
    const { base } = await boot();
    for (const path of ["/v1/runs?limit=1.5", "/v1/audit?limit=2.5", "/v1/events/log?limit=1.5"]) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(200);
    }
  });

  it("acknowledging an unknown alert is a 404", async () => {
    const { base } = await boot();
    const res = await postJson(`${base}/v1/alerts/no-such-alert/ack`, {});
    expect(res.status).toBe(404);
  });

  it("a queue item's payload cannot rewrite the run's factory or arm in its recorded config", async () => {
    const { base, srv } = await boot();
    const res = await postJson(`${base}/v1/queues/default/push`, {
      factoryId: "example-editorial",
      armId: "arm-real",
      items: [{ title: "Rivers", payloadJson: JSON.stringify({ armId: "arm-fake", factoryId: "other", topic: "rivers" }) }],
    });
    const { enqueued } = await readJson(res, Enqueued);
    const row = Schema.decodeUnknownSync(
      Schema.Struct({
        arm_id: Schema.String,
        manifest_json: Schema.fromJsonString(Schema.Struct({ runConfig: Schema.Record(Schema.String, Schema.Json) })),
      }),
    )(srv.db.raw.prepare("SELECT arm_id, manifest_json FROM factory_runs WHERE id = ?").get(must(enqueued[0], "an enqueued run")));
    const manifest = row.manifest_json;
    expect(row.arm_id).toBe("arm-real");
    expect(manifest.runConfig.armId).toBe("arm-real");
    expect(manifest.runConfig.factoryId).toBe("example-editorial");
    expect(manifest.runConfig.topic).toBe("rivers");
  });
  it("unknown API paths are a JSON 404, not the workbench page", async () => {
    const dir = tempDir();
    const web = join(dir, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<!doctype html><title>wb</title>");
    writeFileSync(join(web, "my file.txt"), "spaced");
    const { base } = await servers.boot({ dir, webDistDir: web });
    for (const path of ["/v1/no-such-route", "/v1", "/health/extra"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-type") ?? "", path).toContain("application/json");
    }
    const spa = await fetch(`${base}/runs/abc`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("<title>wb</title>");
    const spaced = await fetch(`${base}/my%20file.txt`);
    expect(await spaced.text()).toBe("spaced");
  });
  it("an oversized request body gets a 413 response, not a reset connection", async () => {
    const { base } = await boot();
    // Closing the socket while the client is still uploading resets it only some of the time,
    // so send several oversized bodies; each must get its 413.
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = await fetch(`${base}/v1/queues/default/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(11 * 1024 * 1024),
      });
      expect(res.status).toBe(413);
      expect((await readJson(res, Schema.Struct({ error: Schema.String }))).error).toContain("exceeds");
    }
    // The discarded remainder was never read as a request: the next call is answered normally.
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
  });

  it("an attachment that is too large, or a form with one, is told so", async () => {
    const { base } = await boot();
    await postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", items: [{ runId: "run_a", title: "A", payloadJson: "{}" }] });
    const upload = (body: FormData | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => fetch(`${base}/v1/runs/run_a/attachments`, { method: "POST", headers, body });
    const picture = new Uint8Array(16 * 1024 * 1024);
    // A closed connection reaches the client before the answer only some of the time.
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = await upload(picture, { "Content-Type": "image/png" });
      expect(res.status).toBe(413);
      expect((await readJson(res, Refused)).code).toBe("payload_too_large");
    }
    const form = await upload(new FormData());
    expect(form.status).toBe(400);
    expect((await readJson(form, Refused)).error).toContain("Allowed: image/png, image/jpeg, image/webp, video/mp4, video/webm");
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("an attachment is kept under its own name and the ending of its type, which its first bytes must show", async () => {
    const { base } = await boot();
    await postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", items: [{ runId: "run_a", title: "A", payloadJson: "{}" }] });
    const upload = (type: string, body: string) =>
      fetch(`${base}/v1/runs/run_a/attachments?filename=${encodeURIComponent("my take.exe")}`, { method: "POST", headers: { "Content-Type": type }, body: Buffer.from(body, "latin1") });
    const Attached = Schema.Struct({ attachment: Schema.Struct({ originalFilename: Schema.String }) });
    const files = [["image/jpeg", "\xff\xd8\xff\xe0", "jpg"], ["image/webp", "RIFF\n\0\0\0WEBPVP8 ", "webp"], ["video/webm", "\x1aE\xdf\xa3", "webm"]] as const;
    for (const [type, body, ending] of files) {
      expect((await readJson(upload(type, body), Attached)).attachment.originalFilename).toBe(`my_take.${ending}`);
      expect((await upload(type, "RIFF\n\0\0\0WAVEfmt ")).status, type).toBe(400);
    }
  });
  // A player recovers from a 416 after a seek past the end, and an R2 outage is not a missing file.
  it("artifact playback passes through R2's 416 and reports R2 failures as server errors", async () => {
    const { srv, base } = await servers.boot({
      r2Config: { accountId: "acct", bucket: "bkt", accessKeyId: "id", secretAccessKey: "secret" },
    });
    srv.db.raw
      .prepare(
        `INSERT INTO artifacts (id, run_id, filename, mime_type, backend, storage_key, uri, sha256, bytes, created_at)
         VALUES ('a1', 'run-r2', 'final.mp4', 'video/mp4', 'cloudflare-r2', 'runs/run-r2/final.mp4', 'r2://bkt/runs/run-r2/final.mp4', 'x', 100, '2026-12-21T00:00:00Z')`,
      )
      .run();
    const realFetch = globalThis.fetch;
    let r2Status = 416;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("r2.cloudflarestorage.com")) {
        return Promise.resolve(
          new Response(null, { status: r2Status, headers: r2Status === 416 ? { "Content-Range": "bytes */100" } : {} }),
        );
      }
      return realFetch(input, init);
    });
    try {
      const get = () =>
        realFetch(`${base}/v1/artifacts/run-r2/final.mp4`, { headers: { Range: "bytes=500-" } });
      const tooFar = await get();
      expect(tooFar.status).toBe(416);
      expect(tooFar.headers.get("content-range")).toBe("bytes */100");
      for (const status of [403, 503]) {
        r2Status = status;
        expect((await get()).status, String(status)).toBe(500);
      }
      r2Status = 404;
      expect((await get()).status).toBe(404);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
