import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import type { AgentProtocolKind } from "../protocol";
import { agentProcess, buildSanitizedOAuthEnv, CLI_AGENT_PROVIDERS, loginProcess, type NormalizedLineOutput, runChatTurn } from "./index";

const cli = (protocol: AgentProtocolKind) => {
  const provider = CLI_AGENT_PROVIDERS.find((candidate) => candidate.protocol === protocol);
  if (!provider) throw new Error(`no CLI provider speaks ${protocol}`);
  return provider;
};
const turn = (protocol: AgentProtocolKind, request: object = {}, setup: object = {}, env: Record<string, string> = {}) =>
  agentProcess(cli(protocol), setup, { model: "auto", prompt: "Go", ...request }, env);

describe("agent CLI commands", () => {
  it("start, resume and fork a conversation the way each CLI does", () => {
    const flags = (protocol: AgentProtocolKind, fork?: boolean) =>
      turn(protocol, fork === undefined ? {} : { nativeSessionId: "n-1", fork }).args.join(" ");
    expect(turn("claude-agent-rpc")).toMatchObject({ bin: "claude", stdinText: "Go\n" });
    expect(flags("claude-agent-rpc")).toContain("--setting-sources");
    expect(flags("claude-agent-rpc")).not.toContain("--resume");
    expect(flags("claude-agent-rpc", false)).toMatch(/--resume n-1$/);
    expect(flags("claude-agent-rpc", true)).toMatch(/--resume n-1 --fork-session$/);
    expect(flags("acp", false)).toContain("--conversation n-1");
    expect(flags("acp", true)).not.toContain("n-1");
    expect(flags("acp")).toMatch(/--print=Go$/);
    expect(flags("pi-rpc", false)).toMatch(/--session n-1 Go$/);
    expect(flags("pi-rpc", true)).toMatch(/--fork n-1 Go$/);
    expect(flags("codex-app-server")).toBe("exec --json --skip-git-repo-check --sandbox read-only Go");
  });

  // A Codex resume or fork turn dropped --sandbox read-only and --model, so it ran with whatever
  // the copied ~/.codex/config.toml said and the default model.
  it("keep a Codex resume or fork read-only, on the chosen model", () => {
    for (const fork of [false, true]) {
      const { args } = turn("codex-app-server", { model: "codex:gpt-5.5", nativeSessionId: "th_1", fork });
      expect(args.slice(0, 3)).toEqual(["exec", fork ? "fork" : "resume", "th_1"]);
      expect(args[args.indexOf('sandbox_mode="read-only"') - 1]).toBe("-c");
      expect(args[args.indexOf("--model") + 1]).toBe("gpt-5.5");
    }
  });

  it("use the program and settings folder the operator set for the provider", () => {
    const setup = { binaryPath: "/opt/claude-2", homePath: "/srv/claude-b" };
    expect(turn("claude-agent-rpc", {}, setup)).toMatchObject({ bin: "/opt/claude-2", env: { CLAUDE_CONFIG_DIR: "/srv/claude-b" } });
    expect(loginProcess(cli("claude-agent-rpc"), setup, {})).toMatchObject({
      bin: "/opt/claude-2",
      args: ["auth", "login"],
      env: { CLAUDE_CONFIG_DIR: "/srv/claude-b", BROWSER: "echo" },
    });
  });
});

describe("agent CLI environments", () => {
  // The worker's own credentials were copied into every agent and login CLI's environment, where a
  // prompt-injected agent could read and use them.
  it("never carry the host's keys or Factorify's own secrets", () => {
    const secrets = ["FACTORIFY_WORKER_TOKEN", "FACTORIFY_OPERATOR_TOKEN", "R2_SECRET_ACCESS_KEY", "ELEVENLABS_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE"];
    const host = { PATH: "/usr/bin", HOME: "/Users/op", ...Object.fromEntries(secrets.map((name) => [name, "secret"])) };
    for (const env of [buildSanitizedOAuthEnv(host), ...CLI_AGENT_PROVIDERS.map((p) => turn(p.protocol, {}, {}, host).env)]) {
      expect(env).toEqual({ PATH: "/usr/bin", HOME: "/Users/op" });
    }
  });

  it("carry a provider's key only when the operator configured one", () => {
    const setup = { apiKey: " user-key ", baseUrl: "https://gateway.example/v1" };
    expect(turn("claude-agent-rpc", {}, setup, { ANTHROPIC_API_KEY: "host" }).env).toEqual({
      ANTHROPIC_API_KEY: "user-key",
      ANTHROPIC_BASE_URL: "https://gateway.example/v1",
    });
    expect(turn("codex-app-server", {}, setup).env).toMatchObject({ OPENAI_API_KEY: "user-key" });
    expect(turn("pi-rpc", {}, setup).args).toContain("user-key");
    expect(turn("pi-rpc", {}, { apiKey: "  " }).args).not.toContain("--api-key");
  });
});

describe("an OpenAI-compatible service", () => {
  const encoder = new TextEncoder();
  const ask = async (answer: Response | Error, extra: object = {}) => {
    const outputs: Array<NormalizedLineOutput> = [];
    const calls: Array<{ readonly url: string; readonly headers: Headers; readonly body: string }> = [];
    const result = await Effect.runPromise(
      runChatTurn(
        {
          turnId: "t1",
          model: "llama",
          messages: [{ role: "user", content: "Hi" }],
          baseUrl: "http://gateway.example/v1/",
          apiKey: "user-key",
          signal: AbortSignal.timeout(5_000),
          onOutput: (output) => outputs.push(output),
          ...extra,
        },
        (url, init) => {
          calls.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body) });
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
        },
      ),
    );
    return { result, outputs, calls };
  };
  const stream = (...parts: ReadonlyArray<string>) =>
    new Response(
      new ReadableStream({
        start: (controller) => {
          for (const part of parts) controller.enqueue(encoder.encode(part));
          controller.close();
        },
      }),
    );

  // Its turns used to run pi with the key and without the address, so a key meant for one
  // service could reach another.
  it("is asked at its own address with its key, and streams its answer", async () => {
    const { result, outputs, calls } = await ask(
      stream('data: {"choices":[{"delta":{"content":"Hel', 'lo"}}]}\n\ndata: {"choices":[{"delta":{"content":" there"}}]}\n', 'data: {"choices":[],"usage":{"total_tokens":42}}\n\ndata: [DONE]\n\n'),
    );
    expect(result).toEqual({ ok: true, text: "Hello there", rateLimited: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://gateway.example/v1/chat/completions");
    expect(calls[0]?.headers.get("Authorization")).toBe("Bearer user-key");
    expect(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(calls[0]?.body ?? "")).toMatchObject({ model: "llama", messages: [{ role: "user", content: "Hi" }], stream: true });
    expect(outputs.map((output) => output.assistantDelta ?? output.events[0]?.usedTokens)).toEqual(["Hello", " there", 42]);
  });

  it("needs no key, and sends none when there is none", async () => {
    const { calls } = await ask(stream('data: {"choices":[{"delta":{"content":"x"}}]}\n'), { apiKey: undefined });
    expect(calls[0]?.headers.has("Authorization")).toBe(false);
  });

  it("reports a refusal, an error in the stream, an empty answer and a lost connection as failures", async () => {
    const limited = await ask(Response.json({ error: { message: "slow down" } }, { status: 429 }));
    expect(limited.result).toEqual({ ok: false, text: "HTTP 429: slow down", rateLimited: true });
    expect((await ask(stream('data: {"error":{"message":"overloaded"}}\n'))).result).toMatchObject({ ok: false, rateLimited: true });
    expect((await ask(stream("data: [DONE]\n"))).result).toMatchObject({ ok: false, text: "The model answered with no text" });
    expect((await ask(new Error("ECONNREFUSED"))).result).toMatchObject({ ok: false, text: "Request failed: ECONNREFUSED" });
  });
});
