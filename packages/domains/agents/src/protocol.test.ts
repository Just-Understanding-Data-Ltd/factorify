import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  assertNoAnthropicApiKey,
  makeStandardizedAgentClient,
  AgentProtocolError,
  type AgentProtocolAdapter,
  type RegisteredAgentProvider,
} from "./protocol";
import { checkAiSpendPreflight } from "@tx-agent-kit/spend";

describe("Standardized Client-to-Agent Protocol (4 OAuth adapters) & AI Spend Caps", () => {
  const providers: ReadonlyArray<RegisteredAgentProvider> = [
    {
      slug: "claude-main",
      name: "Claude Code Max 20x",
      protocol: "claude-agent-rpc",
      accountEmail: "reviewer@example.com",
      hostSlug: "server",
      defaultModel: "claude-sonnet-5-5",
      fallbackSlugs: ["agy-gemini", "codex-main", "pi-local"],
      status: "online",
      fiveHourRemainingPct: 40,
      weeklyRemainingPct: 50,
      reserveFloorPct: 10,
    },
    {
      slug: "agy-gemini",
      name: "Antigravity Gemini",
      protocol: "agy-stream-json",
      accountEmail: "reviewer@example.com",
      hostSlug: "server",
      defaultModel: "gemini-4-neon-medium",
      fallbackSlugs: ["codex-main"],
      status: "online",
      fiveHourRemainingPct: 80,
      weeklyRemainingPct: 25,
      reserveFloorPct: 10,
    },
    {
      slug: "codex-main",
      name: "Codex OAuth",
      protocol: "codex-app-server",
      accountEmail: "reviewer@example.com",
      hostSlug: "studio",
      defaultModel: "gpt-5.6-terra",
      fallbackSlugs: [],
      status: "online",
      fiveHourRemainingPct: 5, // Below 10% reserve floor!
      weeklyRemainingPct: 40,
      reserveFloorPct: 10,
    },
    {
      slug: "pi-local",
      name: "pi Local Qwen",
      protocol: "pi-rpc",
      accountEmail: "local",
      hostSlug: "studio",
      defaultModel: "local/qwen4-35b-a3b",
      fallbackSlugs: [],
      status: "online",
      fiveHourRemainingPct: null,
      weeklyRemainingPct: null,
      reserveFloorPct: 0,
    },
  ];

  it("refuses to run if ANTHROPIC_API_KEY is present in env", async () => {
    const exit = await Effect.runPromiseExit(
      assertNoAnthropicApiKey({ ANTHROPIC_API_KEY: "sk-ant-forbidden" }),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("fails over cleanly from rate-limited claude-agent-rpc to acp while preserving portable AgentThread events", async () => {
    const claudeAdapter: AgentProtocolAdapter = {
      protocol: "claude-agent-rpc",
      sendTurn: (p) =>
        Effect.fail(
          new AgentProtocolError(p.slug, p.protocol, true, true, "5h limit reached"),
        ),
    };
    const acpAdapter: AgentProtocolAdapter = {
      protocol: "agy-stream-json",
      sendTurn: (p, req) =>
        Effect.succeed({
          threadId: req.threadId,
          providerSlug: p.slug,
          protocol: p.protocol,
          model: p.defaultModel,
          text: "Board built on fallback ACP",
          structuredJson: null,
          numTurns: 4,
          inputTokens: 1200,
          outputTokens: 450,
          events: [
            {
              _tag: "TurnStarted",
              threadId: req.threadId,
              turnId: "t1",
              providerSlug: p.slug,
              protocol: p.protocol,
              model: p.defaultModel,
              at: "2026-12-20T21:00:00Z",
            },
            {
              _tag: "TurnCompleted",
              threadId: req.threadId,
              providerSlug: p.slug,
              model: p.defaultModel,
              numTurns: 4,
              inputTokens: 1200,
              outputTokens: 450,
            },
          ],
        }),
    };

    const res = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* makeStandardizedAgentClient({
          providers,
          adapters: { "claude-agent-rpc": claudeAdapter, "agy-stream-json": acpAdapter },
          env: {},
        });
        const reply = yield* client.sendTurnWithFailover("claude-main", {
          threadId: "thread-001",
          prompt: "Build NVR board",
        });
        const history = yield* client.threadEvents("thread-001");
        return { reply, history };
      }),
    );

    expect(res.reply.providerSlug).toBe("agy-gemini");
    expect(res.reply.protocol).toBe("agy-stream-json");
    expect(res.history.some((e) => e._tag === "RateLimited")).toBe(true);
    expect(res.history.some((e) => e._tag === "TurnCompleted")).toBe(true);
  });

  it("enforces AI spend caps and blocks unapproved paid providers", () => {
    const capCfg = {
      perRunMaxMillicents: 25_000,    // $0.25
      perQueueMaxMillicents: 2_500_000, // $25
      dailyUtcMaxMillicents: 5_000_000, // $50
      allowedBilledProviders: ["elevenlabs"],
    };
    expect(
      checkAiSpendPreflight(capCfg, {
        providerId: "fal",
        costKind: "billed",
        estimatedMillicents: 50_000,
        runSpentMillicents: 0,
        queueSpentMillicents: 0,
        dailyUtcSpentMillicents: 0,
      }).trippedCap,
    ).toBe("provider-blocked");

    expect(
      checkAiSpendPreflight(capCfg, {
        providerId: "elevenlabs",
        costKind: "billed",
        estimatedMillicents: 8_000,
        runSpentMillicents: 20_000,
        queueSpentMillicents: 100_000,
        dailyUtcSpentMillicents: 200_000,
      }).trippedCap,
    ).toBe("per-run");

    expect(
      checkAiSpendPreflight(capCfg, {
        providerId: "elevenlabs",
        costKind: "billed",
        estimatedMillicents: 8_000,
        runSpentMillicents: 0,
        queueSpentMillicents: 100_000,
        dailyUtcSpentMillicents: 200_000,
      }).allowed,
    ).toBe(true);
  });
});
