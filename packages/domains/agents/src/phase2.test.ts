import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Layer, Stream } from "effect";
import { enforceLocalFinalCachePolicy } from "@tx-agent-kit/factory-runs";
import {
  buildProtocolSpawnSpec,
  buildSanitizedOAuthEnv,
  extractNativeSessionId,
} from "./oauth-adapters";
import { makeElevenLabsAudioLayer, makeLocalMediaStubLayers } from "./media-adapters";
import { MediaToolkit, MediaToolkitLive } from "./media-ports";

describe("Phase 2: 4 OAuth Protocol Adapters, ElevenLabs Request Stitching & Self-Cleaning Disk", () => {
  it("builds spawn specs with native session resume across all 4 OAuth protocols and strips ANTHROPIC_API_KEY", () => {
    const clean = buildSanitizedOAuthEnv({
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-ant-forbidden",
      ANTHROPIC_AUTH_TOKEN: "tok-forbidden",
    });
    expect(clean.ANTHROPIC_API_KEY).toBeUndefined();
    expect(clean.ANTHROPIC_AUTH_TOKEN).toBeUndefined();

    const claude = buildProtocolSpawnSpec({
      sessionId: "s1",
      protocol: "claude-agent-rpc",
      providerId: "claude-main",
      model: "claude-cli:sonnet",
      prompt: "Build scene",
      workspacePath: "/tmp",
      nativeSessionId: "uuid-123",
    });
    expect(claude.bin).toBe("claude");
    expect(claude.args).toContain("--resume");
    expect(claude.args).toContain("uuid-123");

    const acp = buildProtocolSpawnSpec({
      sessionId: "s2",
      protocol: "acp",
      providerId: "agy-gemini",
      model: "gemini-4-neon-medium",
      prompt: "Review",
      workspacePath: "/tmp",
      nativeSessionId: "conv-99",
    });
    expect(acp.bin).toBe("agy");
    expect(acp.args).toContain("--conversation");

    const codex = buildProtocolSpawnSpec({
      sessionId: "s3",
      protocol: "codex-app-server",
      providerId: "codex-main",
      model: "gpt-5",
      prompt: "Patch",
      workspacePath: "/tmp",
      nativeSessionId: "thr-77",
    });
    expect(codex.bin).toBe("codex");
    expect(codex.args.slice(0, 3)).toEqual(["exec", "resume", "thr-77"]);

    const pi = buildProtocolSpawnSpec({
      sessionId: "s4",
      protocol: "pi-rpc",
      providerId: "pi-local",
      model: "qwen",
      prompt: "Draft",
      workspacePath: "/tmp",
      nativeSessionId: "/tmp/s4.jsonl",
    });
    expect(pi.bin).toBe("pi");
    expect(pi.args).toContain("--session");

    expect(
      extractNativeSessionId("claude-agent-rpc", '{"type":"init","session_id":"abc-uuid"}\n', "fb"),
    ).toBe("abc-uuid");
    expect(
      extractNativeSessionId("codex-app-server", '{"thread_id":"codex-thr-1"}\n', "fb"),
    ).toBe("codex-thr-1");
  });

  it("wires live ElevenLabs AudioGenerationPort with request stitching + spend preflight into effect/ai MediaToolkit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-p2-"));
    try {
      let capturedBody = "";
      const fakeFetch: typeof fetch = async (_url, init) => {
        capturedBody = String(init?.body ?? "");
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "request-id": "el-req-555" },
        });
      };

      const audioLayer = makeElevenLabsAudioLayer({
        apiKey: "test-key",
        outputDir: dir,
        spendCaps: {
          perRunMaxMillicents: 25_000,
          perQueueMaxMillicents: 2_500_000,
          dailyUtcMaxMillicents: 5_000_000,
          allowedBilledProviders: ["elevenlabs"],
        },
        currentSpend: () => ({ runMillicents: 0, queueMillicents: 0, dailyUtcMillicents: 0 }),
        fetchImpl: fakeFetch,
      });

      const layer = MediaToolkitLive.pipe(
        Layer.provide(Layer.mergeAll(audioLayer, makeLocalMediaStubLayers(dir))),
      );

      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const kit = yield* MediaToolkit;
          const s = yield* kit.handle("generate_audio", {
            text: "Notice how the triangle rotates clockwise.",
            voiceId: "Nadia",
            previousRequestIds: ["el-req-552", "el-req-553", "el-req-554"],
            previousText: "First, look at the corner.",
            nextText: "Now compare with option B.",
          });
          return yield* Effect.fromOption(yield* Stream.runHead(s));
        }).pipe(Effect.provide(layer)),
      );

      expect(res.isFailure).toBe(false);
      expect(capturedBody).toContain("previous_request_ids");
      expect(capturedBody).toContain("el-req-554");
      expect(capturedBody).toContain("previous_text");
      expect(capturedBody).toContain("next_text");

      // Self-cleaning disk janitor evicts ONLY R2-verified old files
      const oldVerified = join(dir, "old-backed-up.mp4");
      const oldUnverified = join(dir, "old-not-backed-up.mp4");
      writeFileSync(oldVerified, "video-bytes");
      writeFileSync(oldUnverified, "keep-me-bytes");
      const twentyDaysAgo = new Date(Date.now() - 20 * 86_400_000);
      utimesSync(oldVerified, twentyDaysAgo, twentyDaysAgo);
      utimesSync(oldUnverified, twentyDaysAgo, twentyDaysAgo);

      const ev = await Effect.runPromise(
        enforceLocalFinalCachePolicy({
          cacheDir: dir,
          minFreeGb: 1,
          maxAgeDays: 14,
          verifiedR2Keys: new Set(["old-backed-up.mp4"]),
        }),
      );
      expect(ev.evictedFiles).toEqual(["old-backed-up.mp4"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
