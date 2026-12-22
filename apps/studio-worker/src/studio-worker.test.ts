import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { tryExecutePendingAgentTurn } from "./agent-bridge";
import { makeControlPlaneClient } from "./client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaimSpendLimits } from "@tx-agent-kit/application/control-plane/worker";
import { executeClaimedRun, failRunOnDefect, jobWorkDirName, outputKind, parseManifestPayload } from "./executors";
import { missingR2Settings, startStudioWorker, workerNumbersFromEnv } from "./index";
import { verifyStagedAssets } from "./stage-assets";
import { computeUnifiedAimdLimits } from "./telemetry";

const requestUrl = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

describe("Studio Worker Unified Apple Silicon AIMD Governor", () => {
  it("throttles Remotion render concurrency under RAM or swap pressure and ramps when healthy", () => {
    const congested = computeUnifiedAimdLimits({
      mem: { ramFreeGb: 12, ramTotalGb: 128, swapUsedMb: 512, diskFreeGb: 260 },
      gpuHeavyInFlight: 1,
      maxRenderConcurrency: 3,
      currentRenderCwnd: 3,
    });
    expect(congested.pressureState).toBe("congested");
    expect(congested.renderCwnd).toBe(1);

    const warm = computeUnifiedAimdLimits({
      mem: { ramFreeGb: 45, ramTotalGb: 128, swapUsedMb: 200, diskFreeGb: 260 },
      gpuHeavyInFlight: 1,
      maxRenderConcurrency: 3,
      currentRenderCwnd: 3,
    });
    expect(warm.pressureState).toBe("warm");
    expect(warm.renderCwnd).toBe(2);

    const healthy = computeUnifiedAimdLimits({
      mem: { ramFreeGb: 80, ramTotalGb: 128, swapUsedMb: 0, diskFreeGb: 260 },
      gpuHeavyInFlight: 0,
      maxRenderConcurrency: 3,
      currentRenderCwnd: 2,
    });
    expect(healthy.pressureState).toBe("healthy");
    expect(healthy.renderCwnd).toBe(3);
  });

  // macOS keeps pages in swap long after memory pressure has passed. One worker measured
  // 61.6 GB free (66% free, no pressure) with 6.6 GB of old swap, and swap alone marked it
  // congested, pinning the worker to one job at a time.
  it("does not treat leftover swap as pressure while plenty of RAM is free", () => {
    const leftoverSwap = computeUnifiedAimdLimits({
      mem: { ramFreeGb: 61.6, ramTotalGb: 128, swapUsedMb: 6596, diskFreeGb: 250 },
      gpuHeavyInFlight: 0,
      maxRenderConcurrency: 3,
      currentRenderCwnd: 2,
    });
    expect(leftoverSwap.pressureState).toBe("healthy");
    expect(leftoverSwap.renderCwnd).toBe(3);

    const swapAndLowRam = computeUnifiedAimdLimits({
      mem: { ramFreeGb: 24, ramTotalGb: 128, swapUsedMb: 6596, diskFreeGb: 250 },
      gpuHeavyInFlight: 0,
      maxRenderConcurrency: 3,
      currentRenderCwnd: 3,
    });
    expect(swapAndLowRam.pressureState).toBe("congested");
  });

  it("preserves local intermediates when R2 upload fails (zero silent data loss)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-r2-fail-"));
    try {
      const outcome = await Effect.runPromise(
        executeClaimedRun(
          {
            id: "r2-fail-1",
            factory_id: "example-editorial",
            queue_id: "default",
            arm_id: "default",
            title: "R2 Failure Safety",
            current_stage: "publish",
            manifest_json: '{"payload":{}}',
            attempts: 1,
          },
          {
            r2AccountId: "invalid-account-for-test",
            r2Bucket: "nonexistent",
            r2AccessKeyId: "bad",
            r2SecretAccessKey: "bad",
            remotionCacheDir: join(dir, "remotion"),
            scratchDir: dir,
          },
        ),
      );
      expect(outcome.ok).toBe(false);
      expect(outcome.errorSignature).toBe("r2_backup_failed");
      expect(outcome.intermediateEvicted).toBe(false);
      expect(existsSync(join(dir, "factorify-job-r2-fail-1-attempt-1", "intermediates", "draft.md"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a thrown error inside a job", () => {
  // fs calls (writeFileSync, copyFileSync, rmSync) ran bare inside the job, so ENOSPC or a
  // permissions error became a defect, the discarded runPromise rejected and Node exited,
  // killing every other job in flight and crash-looping under launchd.
  it("fails that run instead of escaping the worker", async () => {
    const outcome = await Effect.runPromise(
      Effect.die(new Error("ENOSPC: no space left on device, write")).pipe(failRunOnDefect("render")),
    );
    expect(outcome).toMatchObject({ ok: false, stageId: "render", errorSignature: "worker_defect" });
    expect(outcome.errorMessage).toContain("ENOSPC");
  });
});

describe("publishing without R2", () => {
  // Without R2 the run was marked passed with a file:// URI inside the job folder, and the
  // worker then deleted that folder, so the only copy of the final artifact was lost. The
  // check now runs before any paid step, so nothing is spent on a run that cannot publish.
  it("names every missing R2 setting so the worker refuses to start", () => {
    expect(missingR2Settings({ R2_BUCKET: "b" })).toEqual(["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]);
    expect(
      missingR2Settings({ R2_ACCOUNT_ID: "a", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "c", R2_SECRET_ACCESS_KEY: "d" }),
    ).toEqual([]);
  });

  it("fails before doing any work when R2 is not fully configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-no-r2-"));
    try {
      const outcome = await Effect.runPromise(
        executeClaimedRun(
          {
            id: "no-r2-1",
            factory_id: "example-editorial",
            queue_id: "default",
            arm_id: "default",
            title: "No R2",
            current_stage: "publish",
            manifest_json: '{"payload":{}}',
            attempts: 1,
          },
          { r2Bucket: "only-the-bucket", remotionCacheDir: join(dir, "remotion"), scratchDir: dir },
          { deferWorkDirCleanup: true },
        ),
      );
      expect(outcome.ok).toBe(false);
      expect(outcome.errorSignature).toBe("r2_not_configured");
      expect(outcome.cleanupDir).toBeUndefined();
      expect(existsSync(join(dir, "factorify-job-no-r2-1-attempt-1"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Deterministic stageAssets pre-render gate", () => {
  it("passes on non-empty staged assets and rejects missing or 0-byte files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-stage-"));
    try {
      mkdirSync(join(dir, "audio"), { recursive: true });
      writeFileSync(join(dir, "audio/narration.mp3"), Buffer.from("fake-mp3-bytes"));
      writeFileSync(join(dir, "empty.mp3"), Buffer.alloc(0));

      const ok = await Effect.runPromise(verifyStagedAssets(dir, ["audio/narration.mp3"]));
      expect(ok.length).toBe(1);
      expect(ok[0]?.bytes).toBeGreaterThan(0);
      expect(ok[0]?.sha256).toHaveLength(64);

      const fail = await Effect.runPromise(
        verifyStagedAssets(dir, ["audio/narration.mp3", "empty.mp3", "missing.mp4"]).pipe(Effect.result),
      );
      expect(fail._tag).toBe("Failure");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worker numbers from the environment", () => {
  it("uses the defaults when unset or blank", () => {
    expect(workerNumbersFromEnv({ FACTORIFY_POLL_MS: "" })).toEqual({
      ok: true,
      values: { maxRenderConcurrency: 3, pollIntervalMs: 3000, heartbeatIntervalMs: 15000 },
    });
  });

  it("rejects values that would spin, stall or disable the worker", () => {
    const out = workerNumbersFromEnv({ FACTORIFY_MAX_RENDER: "0", FACTORIFY_POLL_MS: "3s", FACTORIFY_HEARTBEAT_MS: "-5" });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.invalid).toEqual(["FACTORIFY_MAX_RENDER", "FACTORIFY_POLL_MS", "FACTORIFY_HEARTBEAT_MS"]);
    }
  });
});

describe("scratch folders per attempt", () => {
  it("gives a reclaimed run a fresh folder", () => {
    expect(jobWorkDirName({ id: "run_1", attempts: 1 })).not.toBe(jobWorkDirName({ id: "run_1", attempts: 2 }));
    expect(jobWorkDirName({ id: "run_1", attempts: 1 })).toBe("factorify-job-run_1-attempt-1");
  });
});

describe("requested narration", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const narratedRun = (id: string) => ({
    id,
    factory_id: "example-short",
    queue_id: "default",
    arm_id: "default",
    title: "Narrated short",
    current_stage: "render",
    manifest_json: JSON.stringify({ payload: { outputType: "video/mp4", useElevenLabs: true, script: "Hello" } }),
    attempts: 1,
  });
  const cfgFor = (dir: string, elevenLabsApiKey?: string) => ({
    ...(elevenLabsApiKey ? { elevenLabsApiKey } : {}),
    r2AccountId: "acct",
    r2Bucket: "bucket",
    r2AccessKeyId: "id",
    r2SecretAccessKey: "secret",
    remotionCacheDir: join(dir, "remotion"),
    scratchDir: dir,
  });

  // A refused or missing ElevenLabs key rendered the short over a 440 Hz test tone and
  // reported the run as a success, so it could be published with no voice.
  it("fails the run when ElevenLabs refuses instead of rendering a test tone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-tts-refused-"));
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.startsWith("https://api.elevenlabs.io/")) return Promise.resolve(new Response("quota", { status: 401 }));
      return Promise.reject(new Error("network disabled in test"));
    });
    try {
      const outcome = await Effect.runPromise(executeClaimedRun(narratedRun("tts-refused-1"), cfgFor(dir, "test-key")));
      expect(outcome.ok).toBe(false);
      expect(outcome.errorSignature).toBe("tts_failed");
      expect(outcome.costMillicents ?? 0).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails the run when narration is asked for but no ElevenLabs key is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-tts-nokey-"));
    vi.stubGlobal("fetch", () => Promise.reject(new Error("network disabled in test")));
    try {
      const outcome = await Effect.runPromise(executeClaimedRun(narratedRun("tts-nokey-1"), cfgFor(dir)));
      expect(outcome.ok).toBe(false);
      expect(outcome.errorSignature).toBe("tts_unconfigured");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // CSV pushes store every cell as a string, so useElevenLabs arrived as "true" and the run
  // was rendered over the test tone as if narration had never been asked for.
  it("treats a CSV string flag as a narration request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-tts-csv-"));
    vi.stubGlobal("fetch", () => Promise.reject(new Error("network disabled in test")));
    try {
      const run = {
        ...narratedRun("tts-csv-1"),
        manifest_json: JSON.stringify({ payload: { outputType: "video/mp4", useElevenLabs: "true", script: "Hello" } }),
      };
      const outcome = await Effect.runPromise(executeClaimedRun(run, cfgFor(dir)));
      expect(outcome.ok).toBe(false);
      expect(outcome.errorSignature).toBe("tts_unconfigured");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("narration length", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The background was a fixed 4 second colour and the render used -shortest, so a paid
  // narration of any length was cut to its first 4 seconds while the full script was billed.
  it("keeps the whole narration in the rendered short", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-narration-length-"));
    const ffmpegAvailable = spawnSync("ffmpeg", ["-version"]).status === 0;
    try {
      const narrationPath = join(dir, "voice.mp3");
      if (ffmpegAvailable) {
        spawnSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=7", narrationPath]);
      }
      vi.stubGlobal("fetch", (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.startsWith("https://api.elevenlabs.io/")) {
          return Promise.resolve(new Response(readFileSync(narrationPath), { status: 200 }));
        }
        // R2 accepts every upload.
        return Promise.resolve(new Response(null, { status: 200 }));
      });
      const outcome = await Effect.runPromise(
        executeClaimedRun(
          {
            id: "narration-length-1",
            factory_id: "example-short",
            queue_id: "default",
            arm_id: "default",
            title: "Long narration",
            current_stage: "render",
            manifest_json: JSON.stringify({ payload: { outputType: "video/mp4", useElevenLabs: true, script: "Hello there" } }),
            attempts: 1,
          },
          {
            elevenLabsApiKey: "test-key",
            r2AccountId: "acct",
            r2Bucket: "bucket",
            r2AccessKeyId: "id",
            r2SecretAccessKey: "secret",
            remotionCacheDir: join(dir, "remotion"),
            scratchDir: dir,
          },
        ),
      );
      // Without ffmpeg the worker cannot render video at all, so there is no length to check.
      if (ffmpegAvailable) {
        expect(outcome.ok).toBe(true);
        expect(outcome.probedItems?.[0]?.durationSeconds ?? 0).toBeGreaterThan(6.5);
        expect(outcome.probedItems?.[0]?.durationSeconds ?? 0).toBeLessThan(8);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("spend limits before a paid call", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never calls the provider when the run's cap or the allowed list refuses it, and fails naming the limit", async () => {
    // Without ffmpeg the worker refuses every video before it reaches narration.
    if (spawnSync("ffmpeg", ["-version"]).status !== 0) return;
    const dir = mkdtempSync(join(tmpdir(), "factorify-spend-limits-"));
    let paidCalls = 0;
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      if (requestUrl(input).startsWith("https://api.elevenlabs.io/")) paidCalls += 1;
      return Promise.resolve(new Response("quota", { status: 401 }));
    });
    const attempt = (spendLimits: ClaimSpendLimits) =>
      Effect.runPromise(
        executeClaimedRun(
          {
            id: "spend-limits-1",
            factory_id: "example-short",
            queue_id: "default",
            arm_id: "default",
            title: "Capped narration",
            current_stage: "render",
            manifest_json: JSON.stringify({ payload: { outputType: "video/mp4", useElevenLabs: true, script: "Hello there" } }),
            attempts: 1,
          },
          {
            elevenLabsApiKey: "test-key",
            r2AccountId: "acct",
            r2Bucket: "bucket",
            r2AccessKeyId: "id",
            r2SecretAccessKey: "secret",
            remotionCacheDir: join(dir, "remotion"),
            scratchDir: dir,
          },
          { spendLimits },
        ),
      );
    try {
      // A short script is billed at the 800 millicent minimum.
      const overCap = await attempt({ perRunMaxMillicents: 1_000, allowedBilledProviders: [], runSpentMillicents: 201 });
      expect(overCap).toMatchObject({ ok: false, errorSignature: "spend_refused:per-run" });
      const blocked = await attempt({ perRunMaxMillicents: null, allowedBilledProviders: ["openai"], runSpentMillicents: 0 });
      expect(blocked).toMatchObject({ ok: false, errorSignature: "spend_refused:provider-blocked" });
      expect(paidCalls).toBe(0);

      const atCap = await attempt({ perRunMaxMillicents: 1_000, allowedBilledProviders: ["elevenlabs"], runSpentMillicents: 200 });
      expect(atCap).toMatchObject({ errorSignature: "tts_failed" });
      expect(paidCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("paid provider cost on a failed run", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports the cost of a narration that was cut off, and none for one refused or never delivered", async () => {
    if (spawnSync("ffmpeg", ["-version"]).status !== 0) return;
    const dir = mkdtempSync(join(tmpdir(), "factorify-cut-narration-"));
    const attempt = (answer: () => Promise<Response>, abort?: AbortController) => {
      vi.stubGlobal("fetch", (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          answer().then(resolve, reject);
        }),
      );
      return Effect.runPromise(
        executeClaimedRun(
          {
            id: "cut-narration-1",
            factory_id: "example-short",
            queue_id: "default",
            arm_id: "default",
            title: "Cut narration",
            current_stage: "render",
            manifest_json: JSON.stringify({ payload: { outputType: "video/mp4", useElevenLabs: true, script: "Hello there" } }),
            attempts: 1,
          },
          {
            elevenLabsApiKey: "test-key",
            r2AccountId: "acct",
            r2Bucket: "bucket",
            r2AccessKeyId: "id",
            r2SecretAccessKey: "secret",
            remotionCacheDir: join(dir, "remotion"),
            scratchDir: dir,
          },
          abort ? { signal: abort.signal } : {},
        ),
      );
    };
    try {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 50);
      expect(await attempt(() => new Promise(() => undefined), abort)).toMatchObject({ ok: false, costMillicents: 800, providerId: "elevenlabs" });
      const lostBody = new Response(new ReadableStream({ start: (c) => c.error(new Error("connection reset")) }), { status: 200 });
      expect(await attempt(() => Promise.resolve(lostBody))).toMatchObject({ ok: false, costMillicents: 800 });

      expect(await attempt(() => Promise.resolve(new Response("quota", { status: 401 })))).not.toHaveProperty("costMillicents");
      expect(await attempt(() => Promise.reject(new TypeError("fetch failed")))).not.toHaveProperty("costMillicents");

      // Stopped before the call: the worker never makes it.
      let calls = 0;
      const stopped = new AbortController();
      stopped.abort();
      const early = await attempt(() => {
        calls += 1;
        return Promise.resolve(new Response("audio"));
      }, stopped);
      expect(early).not.toHaveProperty("costMillicents");
      expect(calls).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The ElevenLabs charge was only reported on success, so a render or upload failure after a
  // paid call dropped real spend from the ledger and from the daily cap.
  it("reports the ElevenLabs cost when a later step fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-paid-fail-"));
    let ttsCalls = 0;
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.startsWith("https://api.elevenlabs.io/")) {
        ttsCalls += 1;
        // Not real audio, so the narration check or the render fails after the paid call.
        return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));
      }
      return Promise.reject(new Error("network disabled in test"));
    });
    try {
      const outcome = await Effect.runPromise(
        executeClaimedRun(
          {
            id: "paid-fail-1",
            factory_id: "example-short",
            queue_id: "default",
            arm_id: "default",
            title: "Paid then failed",
            current_stage: "render",
            manifest_json: JSON.stringify({ payload: { outputType: "video/mp4", useElevenLabs: true, script: "Hello" } }),
            attempts: 1,
          },
          {
            elevenLabsApiKey: "test-key",
            r2AccountId: "acct",
            r2Bucket: "bucket",
            r2AccessKeyId: "id",
            r2SecretAccessKey: "secret",
            remotionCacheDir: join(dir, "remotion"),
            scratchDir: dir,
          },
        ),
      );
      expect(outcome.ok).toBe(false);
      if (ttsCalls > 0) {
        expect(outcome.providerId).toBe("elevenlabs");
        expect(outcome.costMillicents ?? 0).toBeGreaterThan(0);
      } else {
        expect(outcome.costMillicents ?? 0).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pending agent turn lookup", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A 503 or timeout reading the run hierarchy was treated as 'no pending chat turn', so the
  // worker ran the paid render pipeline and completed the run while the operator's message
  // went unanswered.
  it("fails the job when the run hierarchy cannot be read, instead of rendering", async () => {
    const calls: Array<string> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const url = requestUrl(input);
      calls.push(url);
      return Promise.resolve(new Response("unavailable", { status: 503 }));
    });
    const client = makeControlPlaneClient({ baseUrl: "http://cp.test", bearerToken: "t", workerId: "w1" });
    const outcome = await Effect.runPromise(
      tryExecutePendingAgentTurn(
        {
          id: "run_chat_1",
          factory_id: "example-short",
          queue_id: "default",
          arm_id: "default",
          title: "Chat turn",
          current_stage: "build",
          manifest_json: "{}",
          attempts: 1,
        },
        client,
      ),
    );
    expect(outcome).not.toBeNull();
    expect(outcome?.ok).toBe(false);
    expect(outcome?.errorSignature).toBe("hierarchy_unavailable");
    expect(calls.every((u) => u.includes("/hierarchy"))).toBe(true);
  });

  // The response was cast to the hierarchy type, so a 200 without agentThread threw a
  // TypeError inside the job instead of being reported as an unreadable hierarchy.
  it("fails the job when the run hierarchy response has the wrong shape", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ sessions: [] })));
    const client = makeControlPlaneClient({ baseUrl: "http://cp.test", bearerToken: "t", workerId: "w1" });
    const outcome = await Effect.runPromise(
      tryExecutePendingAgentTurn(
        {
          id: "run_chat_2",
          factory_id: "example-short",
          queue_id: "default",
          arm_id: "default",
          title: "Chat turn",
          current_stage: "build",
          manifest_json: "{}",
          attempts: 1,
        },
        client,
      ),
    );
    expect(outcome?.ok).toBe(false);
    expect(outcome?.errorSignature).toBe("hierarchy_unavailable");
    expect(outcome?.errorMessage).toContain("Invalid response");
  });
});

describe("artifact keys", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Every attempt uploaded to runs/<id>/<file>, so a reclaimed attempt that was still
  // running could overwrite the object the winning attempt had already published and hashed.
  it("uploads each attempt under its own prefix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-attempt-key-"));
    const puts: Array<string> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = requestUrl(input);
      if ((init?.method ?? "GET") === "PUT") {
        puts.push(new URL(url).pathname);
        return Promise.resolve(new Response("", { status: 200 }));
      }
      return Promise.reject(new Error("network disabled in test"));
    });
    try {
      const outcome = await Effect.runPromise(
        executeClaimedRun(
          {
            id: "run_attempt_key",
            factory_id: "example-editorial",
            queue_id: "default",
            arm_id: "default",
            title: "Attempt key",
            current_stage: "render",
            manifest_json: "{}",
            attempts: 2,
          },
          {
            r2AccountId: "acct",
            r2Bucket: "bucket",
            r2AccessKeyId: "id",
            r2SecretAccessKey: "secret",
            remotionCacheDir: join(dir, "remotion"),
            scratchDir: dir,
          },
        ),
      );
      expect(outcome.ok).toBe(true);
      expect(puts.length).toBeGreaterThan(0);
      for (const path of puts) expect(path).toContain("/runs/run_attempt_key/attempt-2/");
      // No evaluator runs on this path: it reported a constant 91 with 0 blockers, which every
      // run's annotation recorded as an AI pass and calibration counted against human verdicts.
      expect(outcome.rubricScore0to100).toBeUndefined();
      expect(outcome.blockerCount).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

interface FakeHierarchy {
  readonly sessions: ReadonlyArray<Record<string, string | number | null>>;
  readonly agentThread: ReadonlyArray<Record<string, string | number>>;
}

const fakeClaudeTurn = (
  script: ReadonlyArray<string>,
  hierarchy?: FakeHierarchy,
  postDelayMs?: (path: string, body: string) => number,
) => {
  const binDir = mkdtempSync(join(tmpdir(), "factorify-fake-claude-"));
  const workDir = mkdtempSync(join(tmpdir(), "factorify-agent-ws-"));
  const fake = join(binDir, "claude");
  writeFileSync(fake, ["#!/bin/sh", ...script].join("\n"));
  chmodSync(fake, 0o755);
  vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
  const posted: Array<{ readonly path: string; readonly body: string }> = [];
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(requestUrl(input));
    if (url.pathname.endsWith("/hierarchy")) {
      return Promise.resolve(
        Response.json({
          run: { id: "run_fake", factory_id: "f", current_stage: "build", title: "t", manifest_json: "{}" },
          sessions: hierarchy?.sessions ?? [],
          agentThread: hierarchy?.agentThread ?? [
            { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
          ],
        }),
      );
    }
    const body = String(init?.body ?? "");
    const delay = postDelayMs?.(url.pathname, body) ?? 0;
    const record = () => {
      posted.push({ path: url.pathname, body });
      return Response.json({ ok: true });
    };
    return delay > 0 ? new Promise<Response>((r) => setTimeout(() => r(record()), delay)) : Promise.resolve(record());
  });
  const client = makeControlPlaneClient({ baseUrl: "http://cp.test", bearerToken: "t", workerId: "w1" });
  const run = { id: "run_fake", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 };
  const cleanup = () => {
    rmSync(binDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  };
  return { client, run, workDir, posted, cleanup };
};

describe("agent turn stop", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // Abort and the 180 s timeout sent SIGTERM only, and the turn waited for every pipe to
  // close. A CLI that ignored SIGTERM, or a grandchild holding stdout, kept the job (and
  // its renewed lease and worker slot) alive indefinitely.
  it("an aborted turn ends even when the CLI and its children ignore SIGTERM", async () => {
    const t = fakeClaudeTurn(["trap '' TERM", "cat > /dev/null", "sleep 60 &", "sleep 60"]);
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 300);
      const started = Date.now();
      const outcome = await Effect.runPromise(
        tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir, signal: ctrl.signal }),
      );
      expect(outcome?.ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(12_000);
    } finally {
      t.cleanup();
    }
  }, 20_000);
});

describe("agent turns by provider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  const message = (session_id: string, turn_index: number, role: string, content_text: string) => ({
    id: `${session_id}-${turn_index}-${role}`,
    session_id,
    stage_id: "build",
    turn_index,
    role,
    mode: "normal",
    content_text,
    attachments_json: "[]",
  });
  const session = (session_id: string, protocol: string, extra: object = {}) => ({
    session_id,
    protocol,
    provider_id: protocol,
    native_session_id: null,
    ...extra,
  });

  it("report a CLI that exits before reading its prompt, instead of crashing with EPIPE", async () => {
    // Far larger than a pipe buffer, so the write is still pending when the CLI exits.
    const t = fakeClaudeTurn(["exit 3"], { sessions: [], agentThread: [message("s1", 1, "user", "x".repeat(4 * 1024 * 1024))] });
    try {
      const outcome = await Effect.runPromise(tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir }));
      expect(outcome).toMatchObject({ ok: false, errorSignature: "agent_exit_3" });
    } finally {
      t.cleanup();
    }
  });

  it("refuse a protocol this worker does not know rather than running another agent", async () => {
    const t = fakeClaudeTurn(["echo ran"], { sessions: [session("s1", "future-agent")], agentThread: [message("s1", 1, "user", "Go")] });
    try {
      const outcome = await Effect.runPromise(tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir }));
      expect(outcome).toMatchObject({ ok: false, errorSignature: "unknown_agent_protocol" });
    } finally {
      t.cleanup();
    }
  });

  it("send an OpenAI-compatible service the whole conversation at its own address, and nothing when it has none", async () => {
    const t = fakeClaudeTurn([], {
      sessions: [session("s0", "openai-compat"), session("s1", "openai-compat", { parent_session_id: "s0", forked_from_turn: 1 })],
      agentThread: [
        message("s0", 1, "user", "First question"),
        message("s0", 1, "assistant", "First answer"),
        message("s0", 2, "user", "Asked after the fork"),
        message("s1", 1, "user", "Follow up"),
      ],
    });
    const controlPlane = globalThis.fetch;
    const chats: Array<{ readonly url: string; readonly body: string }> = [];
    let credential: object = { providerId: "openai-compat", authMode: "oauth" };
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.endsWith("/chat/completions")) {
        chats.push({ url, body: String(init?.body) });
        return Promise.resolve(new Response('data: {"choices":[{"delta":{"content":"Done"}}]}\n\n'));
      }
      return url.endsWith("/credentials/resolve") ? Promise.resolve(Response.json(credential)) : controlPlane(input, init);
    });
    const attempt = (spendLimits?: ClaimSpendLimits) =>
      Effect.runPromise(
        tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir, ...(spendLimits ? { spendLimits } : {}) }),
      );
    try {
      expect(await attempt()).toMatchObject({ ok: false, errorSignature: "agent_not_configured" });
      expect(chats).toEqual([]);

      credential = { providerId: "openai-compat", authMode: "api_key", apiKey: "k", baseUrl: "http://gateway.test/v1" };
      const notAllowed = { perRunMaxMillicents: null, allowedBilledProviders: ["elevenlabs"], runSpentMillicents: 0 };
      expect(await attempt(notAllowed)).toMatchObject({ ok: false, errorSignature: "spend_refused:provider-blocked" });
      expect(chats).toEqual([]);

      expect(await attempt()).toMatchObject({ ok: true });
      expect(chats[0]?.url).toBe("http://gateway.test/v1/chat/completions");
      const { messages } = JSON.parse(chats[0]?.body ?? "");
      expect(messages.slice(0, 2)).toEqual([
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
      ]);
      expect(messages).toHaveLength(3);
      expect(messages[2].content).toContain("Follow up");
      expect(t.posted.some(({ path, body }) => path.endsWith("/messages") && body.includes("Done"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});

describe("agent turn after the lease is lost", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // The abort listener was added only after the CLI started, so a turn whose lease was
  // already lost still ran the CLI, then posted its assistant message and marked the
  // session failed while the attempt that now owns the run was working on it.
  it("does not start the CLI or write the transcript once aborted", async () => {
    const markerDir = mkdtempSync(join(tmpdir(), "factorify-marker-"));
    const marker = join(markerDir, "ran");
    const t = fakeClaudeTurn(["cat > /dev/null", `touch '${marker}'`, `echo '{"type":"result","result":"hi"}'`]);
    try {
      const ctrl = new AbortController();
      ctrl.abort();
      const outcome = await Effect.runPromise(
        tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir, signal: ctrl.signal }),
      );
      expect(outcome?.ok).toBe(false);
      expect(existsSync(marker)).toBe(false);
      expect(t.posted.filter((p) => p.path.endsWith("/messages") || p.path.endsWith("/sessions"))).toEqual([]);
    } finally {
      t.cleanup();
      rmSync(markerDir, { recursive: true, force: true });
    }
  });
});

describe("agent turn outcome", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // A CLI that reported a usage-limit error but exited 0 counted as a successful turn (the
  // run then moved to passed), and stderr grew without bound into the completion payload.
  it("a rate-limited turn fails even when the CLI exits 0, and stderr stays bounded", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-fake-claude-"));
    const workDir = mkdtempSync(join(tmpdir(), "factorify-agent-ws-"));
    const fake = join(binDir, "claude");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        "cat > /dev/null",
        `node -e 'process.stderr.write("x".repeat(500000))'`,
        `echo '{"type":"error","error":"You have hit your usage limit"}'`,
        "exit 0",
      ].join("\n"),
    );
    chmodSync(fake, 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const posted: Array<{ readonly path: string; readonly body: string }> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(requestUrl(input));
      if (url.pathname.endsWith("/hierarchy")) {
        return Promise.resolve(
          Response.json({
            run: { id: "run_rl", factory_id: "f", current_stage: "build", title: "t", manifest_json: "{}" },
            sessions: [],
            agentThread: [
              { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
            ],
          }),
        );
      }
      posted.push({ path: url.pathname, body: String(init?.body ?? "") });
      return Promise.resolve(Response.json({ ok: true }));
    });
    try {
      const client = makeControlPlaneClient({ baseUrl: "http://cp.test", bearerToken: "t", workerId: "w1" });
      const outcome = await Effect.runPromise(
        tryExecutePendingAgentTurn(
          { id: "run_rl", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 },
          client,
          { workspacePath: workDir },
        ),
      );
      expect(outcome?.ok).toBe(false);
      expect(outcome?.errorSignature).toMatch(/^provider_rate_limit_/);
      expect((outcome?.errorMessage ?? "").length).toBeLessThanOrEqual(8000);
      for (const p of posted) expect(p.body.length, p.path).toBeLessThan(20000);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 20000);
});

describe("agent turn error result", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // Claude reports a failed turn as {"type":"result","is_error":true}. The bridge read it as
  // the answer, so an error result from a CLI that exited 0 passed the stage.
  it("an is_error result fails the turn even when the CLI exits 0", async () => {
    const t = fakeClaudeTurn([
      "cat > /dev/null",
      `echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Tool crashed"}'`,
      "exit 0",
    ]);
    try {
      const outcome = await Effect.runPromise(tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir }));
      expect(outcome?.ok).toBe(false);
      expect(outcome?.errorMessage).toContain("Tool crashed");
      expect(outcome?.errorSignature).toBe("agent_error_result");
    } finally {
      t.cleanup();
    }
  }, 20_000);
});

describe("agent fork turn", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // A fork session starts with no native id of its own, and the bridge dropped the native id
  // for fork turns anyway, so "fork from here" started a blank conversation with none of the
  // parent's context.
  it("forks from the parent session's native conversation", async () => {
    const argsDir = mkdtempSync(join(tmpdir(), "factorify-fork-args-"));
    const argsFile = join(argsDir, "args");
    const base = { stage_id: "build", protocol: "claude-agent-rpc", provider_id: "claude" };
    const t = fakeClaudeTurn(["cat > /dev/null", `echo "$@" > '${argsFile}'`, `echo '{"type":"result","result":"forked"}'`], {
      sessions: [
        { ...base, session_id: "s_parent", native_session_id: "claude-parent-native", parent_session_id: null },
        { ...base, session_id: "s_fork", native_session_id: "", parent_session_id: "s_parent" },
      ],
      agentThread: [
        { id: "m1", session_id: "s_parent", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Start", attachments_json: "[]" },
        { id: "m2", session_id: "s_parent", stage_id: "build", turn_index: 2, role: "assistant", mode: "resume", content_text: "Ok", attachments_json: "[]" },
        { id: "m3", session_id: "s_fork", stage_id: "build", turn_index: 3, role: "user", mode: "fork", content_text: "Try another way", attachments_json: "[]" },
      ],
    });
    try {
      const outcome = await Effect.runPromise(tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir }));
      expect(outcome?.ok).toBe(true);
      const args = readFileSync(argsFile, "utf8");
      expect(args).toContain("--resume claude-parent-native");
      expect(args).toContain("--fork-session");
    } finally {
      t.cleanup();
      rmSync(argsDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("agent fork from an earlier turn", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // A native fork copies the parent's whole conversation. Forking from turn 1 of a longer
  // session must not hand the agent the later turns the operator branched away from.
  it("starts fresh instead of carrying turns after the fork point", async () => {
    const argsDir = mkdtempSync(join(tmpdir(), "factorify-fork-args-"));
    const argsFile = join(argsDir, "args");
    const base = { stage_id: "build", protocol: "claude-agent-rpc", provider_id: "claude" };
    const msg = (id: string, session: string, turn: number, role: string, mode: string) => ({
      id, session_id: session, stage_id: "build", turn_index: turn, role, mode, content_text: "x", attachments_json: "[]",
    });
    const t = fakeClaudeTurn(["cat > /dev/null", `echo "$@" > '${argsFile}'`, `echo '{"type":"result","result":"ok"}'`], {
      sessions: [
        { ...base, session_id: "s_parent", native_session_id: "claude-parent-native", parent_session_id: null },
        { ...base, session_id: "s_fork", native_session_id: "", parent_session_id: "s_parent", forked_from_turn: 1 },
      ],
      agentThread: [
        msg("m1", "s_parent", 1, "user", "normal"),
        msg("m2", "s_parent", 2, "assistant", "resume"),
        msg("m3", "s_parent", 3, "user", "resume"),
        msg("m4", "s_parent", 4, "assistant", "resume"),
        msg("m5", "s_fork", 2, "user", "fork"),
      ],
    });
    try {
      const outcome = await Effect.runPromise(tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir }));
      expect(outcome?.ok).toBe(true);
      const args = readFileSync(argsFile, "utf8");
      expect(args).not.toContain("--resume");
      expect(args).not.toContain("--fork-session");
    } finally {
      t.cleanup();
      rmSync(argsDir, { recursive: true, force: true });
    }
  }, 20_000);
});

const decodeStreamEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      itemType: Schema.String,
      status: Schema.String,
      appendDelta: Schema.optional(Schema.Boolean),
      detailText: Schema.optional(Schema.String),
    }),
  ),
);

describe("agent stream event order", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // Each streamed event was posted without waiting for the one before, so a slow request let
  // later deltas land first (garbled text) and a late delta could append to, or reopen, the
  // final "completed" message.
  it("lands deltas in order and the final message last", async () => {
    const t = fakeClaudeTurn(
      ["cat > /dev/null", "for i in 1 2 3 4 5; do echo \"line $i\"; done"],
      undefined,
      (path, body) => {
        if (!path.endsWith("/stream-events")) return 0;
        const m = /line (\d)/.exec(body);
        return m && body.includes('"appendDelta":true') ? 60 - Number(m[1]) * 10 : 0;
      },
    );
    try {
      const outcome = await Effect.runPromise(tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir }));
      expect(outcome?.ok).toBe(true);
      const msgPosts = t.posted
        .filter((p) => p.path.endsWith("/stream-events"))
        .map((p) => decodeStreamEvent(p.body))
        .filter((p) => p.itemType === "message_delta");
      const deltas = msgPosts.filter((p) => p.appendDelta === true).map((p) => p.detailText?.trim());
      expect(deltas).toEqual(["line 1", "line 2", "line 3", "line 4", "line 5"]);
      expect(msgPosts.at(-1)?.status).toBe("completed");
    } finally {
      t.cleanup();
    }
  }, 20_000);
});

describe("agent stream drain after a lost lease", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // The turn waited for slow stream posts and then posted the final message, transcript and
  // session status even if the lease was lost while it waited.
  it("writes nothing more once the lease is lost while streamed events drain", async () => {
    const t = fakeClaudeTurn(["cat > /dev/null", "echo 'line 1'"], undefined, (path, body) =>
      path.endsWith("/stream-events") && body.includes('"appendDelta":true') ? 3000 : 0,
    );
    try {
      const ctrl = new AbortController();
      const started = Date.now();
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          setTimeout(() => ctrl.abort(), 800);
          return yield* tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir, signal: ctrl.signal });
        }),
      );
      expect(outcome?.ok).toBe(false);
      expect(outcome?.errorSignature).toBe("lease_lost");
      expect(Date.now() - started).toBeLessThan(2500);
      expect(t.posted.filter((p) => p.path.endsWith("/messages") || p.path.endsWith("/sessions"))).toEqual([]);
    } finally {
      t.cleanup();
    }
  }, 20_000);
});

describe("worker stop", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // Agent CLIs run in their own process group. stop() aborted them (SIGTERM) and returned at
  // once, and the process then exited, so the SIGKILL escalation never fired and a CLI that
  // ignored SIGTERM was left running with no worker.
  it("does not return until an aborted agent CLI has been killed", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-stop-claude-"));
    const pidFile = join(binDir, "pid");
    writeFileSync(
      join(binDir, "claude"),
      ["#!/bin/sh", 'if [ "$1" = "auth" ]; then exit 1; fi', `echo $$ > '${pidFile}'`, "trap '' TERM", "cat > /dev/null", "sleep 60"].join("\n"),
    );
    chmodSync(join(binDir, "claude"), 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const run = { id: "run_stop", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 };
    let claims = 0;
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const url = new URL(requestUrl(input));
      if (url.pathname.endsWith("/claim")) {
        claims += 1;
        return Promise.resolve(Response.json({ job: claims === 1 ? run : null }));
      }
      if (url.pathname.endsWith("/hierarchy")) {
        return Promise.resolve(
          Response.json({
            run: { ...run },
            sessions: [],
            agentThread: [
              { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
            ],
          }),
        );
      }
      if (url.pathname.endsWith("/oauth/poll")) {
        return Promise.resolve(Response.json({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }));
      }
      return Promise.resolve(Response.json({ ok: true, renewed: true }));
    });
    let pid = 0;
    try {
      const handle = await Effect.runPromise(
        startStudioWorker({
          controlPlaneUrl: "http://cp.test",
          bearerToken: "t",
          workerId: "w1",
          hostSlug: "studio",
          name: "Studio",
          capabilities: ["render"],
          maxRenderConcurrency: 1,
          pollIntervalMs: 50,
          heartbeatIntervalMs: 60_000,
          shutdownGraceMs: 200,
          runtime: { remotionCacheDir: join(binDir, "remotion"), scratchDir: binDir },
        }),
      );
      for (let i = 0; i < 100 && !existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 50));
      pid = Number(readFileSync(pidFile, "utf8").trim());
      await Effect.runPromise(handle.stop());
      const alive = (() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })();
      expect(alive).toBe(false);
    } finally {
      if (pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      rmSync(binDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("worker completion", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // complete() gave up after 4 retries (about 15 s) and the lease stopped renewing when the job
  // ended, so a control-plane restart longer than that lost a finished, already-paid job, which
  // was then run again after its lease expired.
  it("keeps renewing the lease and retrying completion through a control-plane outage", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-complete-claude-"));
    writeFileSync(
      join(binDir, "claude"),
      ["#!/bin/sh", 'if [ "$1" = "auth" ]; then exit 1; fi', "cat > /dev/null", `echo '{"type":"result","result":"done"}'`].join("\n"),
    );
    chmodSync(join(binDir, "claude"), 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const run = { id: "run_outage", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 };
    let claims = 0;
    const calls: Array<string> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const url = new URL(requestUrl(input));
      const kind = url.pathname.split("/").pop() ?? "";
      calls.push(kind);
      if (kind === "claim") {
        claims += 1;
        return Promise.resolve(Response.json({ job: claims === 1 ? run : null }));
      }
      if (kind === "hierarchy") {
        return Promise.resolve(
          Response.json({
            run: { ...run },
            sessions: [],
            agentThread: [
              { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
            ],
          }),
        );
      }
      if (kind === "poll") return Promise.resolve(Response.json({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }));
      if (kind === "complete") {
        const n = calls.filter((c) => c === "complete").length;
        return Promise.resolve(n <= 6 ? new Response("down", { status: 503 }) : Response.json({ ok: true }));
      }
      return Promise.resolve(Response.json({ ok: true, renewed: true }));
    });
    try {
      const handle = await Effect.runPromise(
        startStudioWorker({
          controlPlaneUrl: "http://cp.test",
          bearerToken: "t",
          workerId: "w1",
          hostSlug: "studio",
          name: "Studio",
          capabilities: ["render"],
          maxRenderConcurrency: 1,
          pollIntervalMs: 50,
          heartbeatIntervalMs: 60_000,
          leaseRenewIntervalMs: 20,
          completeRetryBaseMs: 20,
          runtime: { remotionCacheDir: join(binDir, "remotion"), scratchDir: binDir },
        }),
      );
      for (let i = 0; i < 100 && calls.filter((c) => c === "complete").length < 7; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await Effect.runPromise(handle.stop());
      expect(calls.filter((c) => c === "complete").length).toBe(7);
      const firstComplete = calls.indexOf("complete");
      expect(calls.slice(firstComplete).filter((c) => c === "renew-lease").length).toBeGreaterThan(0);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  }, 30_000);
});

// The worker read only manifest.payload, so a bandit arm's config (written to manifest.config by
// schedules, webhooks and queue push) never changed what was rendered.
describe("run payload from the manifest", () => {
  it("applies the arm's config under the run's own payload", () => {
    const fields = parseManifestPayload(
      JSON.stringify({ config: { role: "explore", slideCount: 8, voiceId: "arm-voice", tone: null }, payload: { outputType: "image/carousel", voiceId: "run-voice" } }),
    );
    expect(fields.slideCount).toBe(8);
    expect(fields.voiceId).toBe("run-voice");
    expect(fields.outputType).toBe("image/carousel");
    expect("tone" in fields).toBe(false);
  });
  it("reads a manifest without config or with bad JSON", () => {
    expect(parseManifestPayload(JSON.stringify({ payload: { slideCount: 3 } }))).toEqual({ slideCount: 3 });
    expect(parseManifestPayload("{not json")).toEqual({});
  });
});

describe("attachment-only agent turn", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // The workbench lets an operator send a turn with only an image or video attached: a user
  // message with content_text "" and the attachments in attachments_json. The bridge returned
  // null for blank text, so the worker ran the render pipeline and marked the run passed,
  // leaving the operator's turn unanswered.
  // @spec INV-DISPATCH-018
  it("runs the agent CLI for a user turn that has attachments but no text", async () => {
    const markerDir = mkdtempSync(join(tmpdir(), "factorify-att-only-"));
    const marker = join(markerDir, "ran");
    const t = fakeClaudeTurn(
      ["cat > /dev/null", `touch '${marker}'`, `echo '{"type":"result","result":"looked at it"}'`],
      {
        sessions: [],
        agentThread: [
          {
            id: "m1",
            session_id: "s1",
            stage_id: "build",
            turn_index: 1,
            role: "user",
            mode: "resume",
            content_text: "",
            attachments_json: JSON.stringify([{ artifactId: "art_1", mimeType: "image/png", filename: "att_1-ref.png" }]),
          },
        ],
      },
    );
    try {
      const outcome = await Effect.runPromise(tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir }));
      expect(outcome).not.toBeNull();
      expect(outcome?.ok).toBe(true);
      expect(existsSync(marker)).toBe(true);
    } finally {
      t.cleanup();
      rmSync(markerDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("agent turn aborted before the CLI starts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // signal.aborted was checked before the "inProgress" stream event was posted, and the abort
  // listener was added only after the CLI spawned. A lease lost while that post was in flight
  // was missed: the CLI ran the whole turn in its own process group.
  // @spec INV-DISPATCH-015
  it("does not start the CLI when the lease is lost while the first stream event posts", async () => {
    const markerDir = mkdtempSync(join(tmpdir(), "factorify-abort-gap-"));
    const marker = join(markerDir, "ran");
    const t = fakeClaudeTurn(
      ["cat > /dev/null", `touch '${marker}'`, "sleep 3", `echo '{"type":"result","result":"hi"}'`],
      undefined,
      (path, body) => (path.endsWith("/stream-events") && body.includes('"inProgress"') ? 400 : 0),
    );
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 100);
      const started = Date.now();
      const outcome = await Effect.runPromise(
        tryExecutePendingAgentTurn(t.run, t.client, { workspacePath: t.workDir, signal: ctrl.signal }),
      );
      expect(outcome?.errorSignature).toBe("lease_lost");
      expect(existsSync(marker)).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      t.cleanup();
      rmSync(markerDir, { recursive: true, force: true });
    }
  }, 20_000);

  // pollOnce checked draining only before the claim. A claim that returned after stop() began
  // started its job anyway, with an abort controller that stop() had already swept.
  // @spec INV-DISPATCH-015
  it("does not run a job whose claim returns after stop() has begun", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-claim-drain-"));
    const marker = join(binDir, "ran");
    writeFileSync(
      join(binDir, "claude"),
      ["#!/bin/sh", 'if [ "$1" = "auth" ]; then exit 1; fi', `touch '${marker}'`, "cat > /dev/null", `echo '{"type":"result","result":"hi"}'`].join("\n"),
    );
    chmodSync(join(binDir, "claude"), 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const run = { id: "run_claim_drain", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 };
    let stopping = false;
    let claims = 0;
    const calls: Array<string> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const kind = new URL(requestUrl(input)).pathname.split("/").pop() ?? "";
      calls.push(kind);
      if (kind === "claim") {
        claims += 1;
        if (claims > 1) return Promise.resolve(Response.json({ job: null }));
        // The claim is answered only after stop() has started.
        return new Promise<Response>((resolve) => {
          const wait = setInterval(() => {
            if (!stopping) return;
            clearInterval(wait);
            setTimeout(() => resolve(Response.json({ job: run })), 50);
          }, 10);
        });
      }
      if (kind === "hierarchy") {
        return Promise.resolve(
          Response.json({
            sessions: [],
            agentThread: [
              { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
            ],
          }),
        );
      }
      if (kind === "poll") return Promise.resolve(Response.json({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }));
      return Promise.resolve(Response.json({ ok: true, renewed: true }));
    });
    try {
      const handle = await Effect.runPromise(
        startStudioWorker({
          controlPlaneUrl: "http://cp.test",
          bearerToken: "t",
          workerId: "w1",
          hostSlug: "studio",
          name: "Studio",
          capabilities: ["render"],
          maxRenderConcurrency: 1,
          pollIntervalMs: 50,
          heartbeatIntervalMs: 60_000,
          shutdownGraceMs: 1_000,
          runtime: { remotionCacheDir: join(binDir, "remotion"), scratchDir: binDir },
        }),
      );
      for (let i = 0; i < 100 && !calls.includes("claim"); i += 1) await new Promise((r) => setTimeout(r, 20));
      stopping = true;
      await Effect.runPromise(handle.stop());
      expect(calls).not.toContain("hierarchy");
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("worker completion refused", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // Every status but 409 and 404 was retried for about a minute, so a 400 or 401 completion
  // held the job's slot and renewed its lease for nothing before giving up.
  // @spec INV-DISPATCH-012
  it("stops at once on a non-retryable 4xx and retries a 503", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-complete-4xx-"));
    writeFileSync(
      join(binDir, "claude"),
      ["#!/bin/sh", 'if [ "$1" = "auth" ]; then exit 1; fi', "cat > /dev/null", `echo '{"type":"result","result":"done"}'`].join("\n"),
    );
    chmodSync(join(binDir, "claude"), 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const runs = [
      { id: "run_400", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 },
      { id: "run_503", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 },
    ];
    let claims = 0;
    const completes: Array<string> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const kind = new URL(requestUrl(input)).pathname.split("/").pop() ?? "";
      if (kind === "claim") {
        claims += 1;
        return Promise.resolve(Response.json({ job: runs[claims - 1] ?? null }));
      }
      if (kind === "hierarchy") {
        return Promise.resolve(
          Response.json({
            sessions: [],
            agentThread: [
              { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
            ],
          }),
        );
      }
      if (kind === "poll") return Promise.resolve(Response.json({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }));
      if (kind === "complete") {
        const body = String(init?.body ?? "");
        completes.push(body);
        return Promise.resolve(new Response("refused", { status: body.includes("run_400") ? 400 : 503 }));
      }
      return Promise.resolve(Response.json({ ok: true, renewed: true }));
    });
    try {
      const handle = await Effect.runPromise(
        startStudioWorker({
          controlPlaneUrl: "http://cp.test",
          bearerToken: "t",
          workerId: "w1",
          hostSlug: "studio",
          name: "Studio",
          capabilities: ["render"],
          maxRenderConcurrency: 1,
          pollIntervalMs: 50,
          heartbeatIntervalMs: 60_000,
          completeRetryBaseMs: 10,
          runtime: { remotionCacheDir: join(binDir, "remotion"), scratchDir: binDir },
        }),
      );
      for (let i = 0; i < 200 && completes.filter((b) => b.includes("run_503")).length < 7; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await Effect.runPromise(handle.stop());
      expect(completes.filter((b) => b.includes("run_400"))).toHaveLength(1);
      expect(completes.filter((b) => b.includes("run_503"))).toHaveLength(7);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("lease renewal cadence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // Renewal ran on a fixed 30 s interval and ignored the TTL the control plane granted, so a
  // 15 s lease lapsed mid-stage.
  // @spec INV-DISPATCH-013
  it("renews within a third of the TTL the control plane grants", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-renew-ttl-"));
    writeFileSync(
      join(binDir, "claude"),
      ["#!/bin/sh", 'if [ "$1" = "auth" ]; then exit 1; fi', "cat > /dev/null", "sleep 1.5", `echo '{"type":"result","result":"done"}'`].join("\n"),
    );
    chmodSync(join(binDir, "claude"), 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const run = { id: "run_ttl", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 };
    let claims = 0;
    const calls: Array<string> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request) => {
      const kind = new URL(requestUrl(input)).pathname.split("/").pop() ?? "";
      calls.push(kind);
      if (kind === "claim") {
        claims += 1;
        return Promise.resolve(Response.json({ job: claims === 1 ? run : null }));
      }
      if (kind === "hierarchy") {
        return Promise.resolve(
          Response.json({
            sessions: [],
            agentThread: [
              { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
            ],
          }),
        );
      }
      if (kind === "poll") return Promise.resolve(Response.json({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }));
      // A 0.3 s lease: renewals must come at least every 100 ms.
      if (kind === "renew-lease") return Promise.resolve(Response.json({ ok: true, renewed: true, leaseTtlSec: 0.3 }));
      return Promise.resolve(Response.json({ ok: true }));
    });
    try {
      const handle = await Effect.runPromise(
        startStudioWorker({
          controlPlaneUrl: "http://cp.test",
          bearerToken: "t",
          workerId: "w1",
          hostSlug: "studio",
          name: "Studio",
          capabilities: ["render"],
          maxRenderConcurrency: 1,
          pollIntervalMs: 50,
          heartbeatIntervalMs: 60_000,
          runtime: { remotionCacheDir: join(binDir, "remotion"), scratchDir: binDir },
        }),
      );
      for (let i = 0; i < 200 && !calls.includes("complete"); i += 1) await new Promise((r) => setTimeout(r, 25));
      await Effect.runPromise(handle.stop());
      const duringJob = calls.slice(calls.indexOf("claim"), calls.indexOf("complete")).filter((c) => c === "renew-lease");
      expect(duringJob.length).toBeGreaterThanOrEqual(8);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("worker stop with an unreachable control plane", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // stop() awaited drain() (a 15 s request timeout) before the grace period and the abort, and
  // deregister had the same timeout, so with the control plane unreachable the abort landed at
  // about 15 s and stop() ran past launchd's 20 s SIGKILL, leaving detached agent CLIs behind.
  // @spec INV-DISPATCH-014
  it("aborts in-flight agent CLIs within the grace period and stops inside launchd's budget", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-stop-hang-"));
    const pidFile = join(binDir, "pid");
    const termFile = join(binDir, "term");
    writeFileSync(
      join(binDir, "claude"),
      [
        "#!/bin/sh",
        'if [ "$1" = "auth" ]; then exit 1; fi',
        `echo $$ > '${pidFile}'`,
        `trap 'date +%s > "${termFile}"; exit 143' TERM`,
        "cat > /dev/null",
        "sleep 60 & wait",
      ].join("\n"),
    );
    chmodSync(join(binDir, "claude"), 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const run = { id: "run_stop_hang", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 1 };
    let claims = 0;
    let unreachable = false;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const kind = new URL(requestUrl(input)).pathname.split("/").pop() ?? "";
      if (unreachable) {
        // Blackholed host: only the client's request timeout ends the call.
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))));
      }
      if (kind === "claim") {
        claims += 1;
        return Promise.resolve(Response.json({ job: claims === 1 ? run : null }));
      }
      if (kind === "hierarchy") {
        return Promise.resolve(
          Response.json({
            sessions: [],
            agentThread: [
              { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
            ],
          }),
        );
      }
      if (kind === "poll") return Promise.resolve(Response.json({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }));
      return Promise.resolve(Response.json({ ok: true, renewed: true }));
    });
    let pid = 0;
    try {
      const handle = await Effect.runPromise(
        startStudioWorker({
          controlPlaneUrl: "http://cp.test",
          bearerToken: "t",
          workerId: "w1",
          hostSlug: "studio",
          name: "Studio",
          capabilities: ["render"],
          maxRenderConcurrency: 1,
          pollIntervalMs: 50,
          heartbeatIntervalMs: 60_000,
          shutdownGraceMs: 200,
          runtime: { remotionCacheDir: join(binDir, "remotion"), scratchDir: binDir },
        }),
      );
      for (let i = 0; i < 100 && !existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 50));
      pid = Number(readFileSync(pidFile, "utf8").trim());
      unreachable = true;
      const started = Date.now();
      const stopping = Effect.runPromise(handle.stop());
      await new Promise((r) => setTimeout(r, 3_000));
      expect(existsSync(termFile)).toBe(true);
      await stopping;
      expect(Date.now() - started).toBeLessThan(19_000);
    } finally {
      if (pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      rmSync(binDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("paid spend on an aborted job", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** A narrated short whose ElevenLabs call is charged and answers 150 ms later, abort or not. */
  const narratedShort = (renewed: boolean) => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-abort-spend-"));
    // hasFfmpeg() only runs `ffmpeg -version`; the aborted render then fails.
    writeFileSync(join(binDir, "ffmpeg"), ["#!/bin/sh", 'if [ "$1" = "-version" ]; then exit 0; fi', "sleep 5"].join("\n"));
    chmodSync(join(binDir, "ffmpeg"), 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const run = {
      id: "run_abort_spend",
      factory_id: "example-short",
      queue_id: "default",
      arm_id: "default",
      title: "t",
      current_stage: "render",
      manifest_json: JSON.stringify({ payload: { outputType: "video/mp4", useElevenLabs: true, script: "Hello" } }),
      attempts: 1,
    };
    let claims = 0;
    const calls: Array<{ readonly kind: string; readonly body: string }> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const href = requestUrl(input);
      if (href.startsWith("https://api.elevenlabs.io/")) {
        calls.push({ kind: "tts", body: "" });
        return new Promise<Response>((r) => setTimeout(() => r(new Response(new Uint8Array([1, 2, 3, 4]))), 150));
      }
      const kind = new URL(href).pathname.split("/").pop() ?? "";
      calls.push({ kind, body: String(init?.body ?? "") });
      if (kind === "claim") {
        claims += 1;
        return Promise.resolve(Response.json({ job: claims === 1 ? run : null }));
      }
      if (kind === "hierarchy") return Promise.resolve(Response.json({ sessions: [], agentThread: [] }));
      if (kind === "poll") return Promise.resolve(Response.json({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }));
      // A lost lease is lost while the paid call is in flight, not before it.
      if (kind === "renew-lease") return Promise.resolve(Response.json({ ok: true, renewed: renewed || !calls.some((c) => c.kind === "tts") }));
      // The lease has moved on (lost, or released by deregister): the control plane refuses.
      if (kind === "complete") return Promise.resolve(new Response("conflict", { status: 409 }));
      return Promise.resolve(Response.json({ ok: true }));
    });
    const start = (shutdownGraceMs: number) =>
      Effect.runPromise(
        startStudioWorker({
          controlPlaneUrl: "http://cp.test",
          bearerToken: "t",
          workerId: "w1",
          hostSlug: "studio",
          name: "Studio",
          capabilities: ["render"],
          maxRenderConcurrency: 1,
          pollIntervalMs: 50,
          heartbeatIntervalMs: 60_000,
          leaseRenewIntervalMs: 30,
          completeRetryBaseMs: 20,
          shutdownGraceMs,
          runtime: {
            elevenLabsApiKey: "test-key",
            r2AccountId: "acct",
            r2Bucket: "bucket",
            r2AccessKeyId: "id",
            r2SecretAccessKey: "secret",
            remotionCacheDir: join(binDir, "remotion"),
            scratchDir: binDir,
          },
        }),
      );
    return { calls, start, cleanup: () => rmSync(binDir, { recursive: true, force: true }) };
  };

  // index.ts returned straight after an abort without calling complete(), so the cost of a TTS
  // call that had already been charged never reached the control plane, although
  // completeWorkerRun's lost-lease conflict branch exists to record exactly that spend once.
  // @spec INV-DISPATCH-016
  it("reports the TTS cost once, with its attempt, when the lease was lost", async () => {
    const t = narratedShort(false);
    try {
      const handle = await t.start(2_000);
      await new Promise((r) => setTimeout(r, 1_500));
      await Effect.runPromise(handle.stop());
      const completes = t.calls.filter((c) => c.kind === "complete");
      expect(completes).toHaveLength(1);
      expect(completes[0]?.body).toMatch(/"costMillicents":[1-9]/);
      expect(completes[0]?.body).toContain('"attempt":1');
      expect(completes[0]?.body).toContain('"errorSignature":"lease_lost"');
    } finally {
      t.cleanup();
    }
  }, 30_000);

  // A shutdown abort leaves the lease held: a failed completion then would fail the run, so the
  // spend is reported only after deregister has released the lease.
  // @spec INV-DISPATCH-016
  it("reports the TTS cost after deregistering when stop() aborts the job", async () => {
    const t = narratedShort(true);
    try {
      const handle = await t.start(0);
      for (let i = 0; i < 100 && !t.calls.some((c) => c.kind === "tts"); i += 1) await new Promise((r) => setTimeout(r, 10));
      await Effect.runPromise(handle.stop());
      const kinds = t.calls.map((c) => c.kind);
      const completes = t.calls.filter((c) => c.kind === "complete");
      expect(completes).toHaveLength(1);
      expect(completes[0]?.body).toMatch(/"costMillicents":[1-9]/);
      expect(completes[0]?.body).toContain('"errorSignature":"worker_shutdown"');
      expect(kinds.indexOf("deregister")).toBeGreaterThan(-1);
      expect(kinds.indexOf("deregister")).toBeLessThan(kinds.indexOf("complete"));
    } finally {
      t.cleanup();
    }
  }, 30_000);
});

describe("cancellation requested on renewal", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // The renew reply gains cancelRequested once a run's cancellation is requested. The worker
  // stops the stage (its agent CLI included) and reports the cancellation for its attempt.
  // @spec INV-DISPATCH-005
  it("stops the agent CLI and reports the cancellation", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "factorify-cancel-"));
    const pidFile = join(binDir, "pid");
    writeFileSync(
      join(binDir, "claude"),
      ["#!/bin/sh", 'if [ "$1" = "auth" ]; then exit 1; fi', `echo $$ > '${pidFile}'`, "cat > /dev/null", "sleep 30"].join("\n"),
    );
    chmodSync(join(binDir, "claude"), 0o755);
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    const run = { id: "run_cancel", factory_id: "f", queue_id: "default", arm_id: "default", title: "t", current_stage: "build", manifest_json: "{}", attempts: 2 };
    let claims = 0;
    const completes: Array<string> = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const kind = new URL(requestUrl(input)).pathname.split("/").pop() ?? "";
      if (kind === "claim") {
        claims += 1;
        return Promise.resolve(Response.json({ job: claims === 1 ? run : null }));
      }
      if (kind === "hierarchy") {
        return Promise.resolve(
          Response.json({
            sessions: [],
            agentThread: [
              { id: "m1", session_id: "s1", stage_id: "build", turn_index: 1, role: "user", mode: "normal", content_text: "Do it", attachments_json: "[]" },
            ],
          }),
        );
      }
      if (kind === "poll") return Promise.resolve(Response.json({ pendingFlows: [], submittedCodes: [], cancelledFlowIds: [] }));
      if (kind === "renew-lease") {
        return Promise.resolve(Response.json({ ok: true, renewed: true, leaseTtlSec: 60, cancelRequested: existsSync(pidFile) }));
      }
      if (kind === "complete") completes.push(String(init?.body ?? ""));
      return Promise.resolve(Response.json({ ok: true }));
    });
    try {
      const handle = await Effect.runPromise(
        startStudioWorker({
          controlPlaneUrl: "http://cp.test",
          bearerToken: "t",
          workerId: "w1",
          hostSlug: "studio",
          name: "Studio",
          capabilities: ["render"],
          maxRenderConcurrency: 1,
          pollIntervalMs: 50,
          heartbeatIntervalMs: 60_000,
          leaseRenewIntervalMs: 50,
          runtime: { remotionCacheDir: join(binDir, "remotion"), scratchDir: binDir },
        }),
      );
      const started = Date.now();
      for (let i = 0; i < 200 && completes.length === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
      await Effect.runPromise(handle.stop());
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(completes).toHaveLength(1);
      expect(completes[0]).toContain('"errorSignature":"cancel_requested"');
      expect(completes[0]).toContain('"attempt":2');
      expect(completes[0]).toContain('"ok":false');
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("agent workspace per attempt", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // Every attempt of a run shared one workspace folder, so an attempt that had lost its lease
  // could still write into the folder its replacement was working in.
  // @spec INV-DISPATCH-017
  it("runs each attempt's CLI in its own workspace", async () => {
    const cwdDir = mkdtempSync(join(tmpdir(), "factorify-ws-cwd-"));
    const cwdFile = join(cwdDir, "cwd");
    const t = fakeClaudeTurn(["cat > /dev/null", `pwd >> '${cwdFile}'`, `echo '{"type":"result","result":"ok"}'`]);
    try {
      for (const attempts of [1, 2]) {
        const outcome = await Effect.runPromise(
          tryExecutePendingAgentTurn({ ...t.run, attempts }, t.client, { workspacePath: t.workDir }),
        );
        expect(outcome?.ok).toBe(true);
      }
      const cwds = readFileSync(cwdFile, "utf8").trim().split("\n");
      expect(cwds).toHaveLength(2);
      expect(cwds[0]).toMatch(/\/run_fake\/attempt-1$/);
      expect(cwds[1]).toMatch(/\/run_fake\/attempt-2$/);
    } finally {
      t.cleanup();
      rmSync(cwdDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("explicit outputType", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The factory id heuristic ("video", "short", "clip", "slide", "carousel" in the id) was
  // checked alongside outputType, so a video-script-writer factory asking for JSON rendered an
  // MP4 (or failed for want of ffmpeg).
  it("renders JSON for outputType application/json even when the factory id contains 'video'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-outtype-"));
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("", { status: 200 })));
    try {
      const outcome = await Effect.runPromise(
        executeClaimedRun(
          {
            id: "run_outtype",
            factory_id: "video-script-writer",
            queue_id: "default",
            arm_id: "default",
            title: "t",
            current_stage: "build",
            manifest_json: JSON.stringify({ payload: { outputType: "application/json" } }),
            attempts: 1,
          },
          {
            r2AccountId: "acct",
            r2Bucket: "bucket",
            r2AccessKeyId: "id",
            r2SecretAccessKey: "secret",
            remotionCacheDir: join(dir, "remotion"),
            scratchDir: dir,
          },
        ),
      );
      expect(outcome.ok).toBe(true);
      expect(outcome.artifactMimeType).toBe("application/json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the factory id only when no outputType is given", () => {
    expect(outputKind("text/markdown", "example-short")).toBe("markdown");
    expect(outputKind("image/png", "video-factory")).toBe("carousel");
    expect(outputKind("video/mp4", "slide-deck")).toBe("video");
    expect(outputKind(undefined, "example-short")).toBe("video");
    expect(outputKind(undefined, "slide-carousel-video")).toBe("carousel");
    expect(outputKind(undefined, "example-editorial")).toBe("markdown");
  });
});
