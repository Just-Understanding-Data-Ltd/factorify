import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readStreamLine } from "@tx-agent-kit/provider-core";
import { turnProcess } from "@tx-agent-kit/provider-core/node";
import { ANSWER, cliStandIn, describeProvider, type RequestChanges, SOMETHING_BROKE, turnRequest } from "@tx-agent-kit/provider-testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { codexAgent, codexProvider } from "./index";

const started = { type: "thread.started", thread_id: "codex-th-1" };
const failed = (message: string) => ({ lines: [started, { type: "turn.failed", error: { message } }], exitCode: 1 });

describeProvider(
  codexProvider,
  cliStandIn({
    answers: {
      lines: [
        started,
        { type: "turn.started" },
        { type: "item.completed", item: { id: "item_0", type: "reasoning", text: "Saying hello" } },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: ANSWER } },
        { type: "turn.completed", usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122 } },
      ],
    },
    "uses a tool": {
      lines: [
        started,
        { type: "item.started", item: { id: "item_0", type: "mcp_tool_call", server: "factorify", tool: "look_up_price", arguments: { sku: "A1" }, status: "in_progress" } },
        { type: "item.completed", item: { id: "item_0", type: "mcp_tool_call", server: "factorify", tool: "look_up_price", arguments: { sku: "A1" }, status: "completed" } },
        { type: "item.completed", item: { id: "item_1", type: "agent_message", text: ANSWER } },
        { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } },
      ],
    },
    fails: failed(SOMETHING_BROKE),
    "is rate limited": failed("You have hit your usage limit."),
    "is signed out": failed("unexpected status 401 Unauthorized: Missing bearer or basic authentication in header"),
  }, {
    argument: "debug",
    lines: [
      {
        models: [
          {
            slug: "gpt-a",
            display_name: "GPT A",
            visibility: "list",
            default_reasoning_level: "medium",
            supported_reasoning_levels: ["low", "medium", "ultra"].map((effort) => ({ effort, description: `${effort} effort` })),
            service_tiers: [{ id: "priority", name: "Fast", description: "Faster, at a higher price" }],
          },
          { slug: "gpt-b", display_name: "GPT B", visibility: "list", supported_reasoning_levels: [{ effort: "low", description: null }, { effort: "xhigh" }], service_tiers: [] },
          { slug: "gpt-internal", visibility: "hide", supported_reasoning_levels: [{ effort: "low" }] },
        ],
      },
    ],
  }),
  // As the program is given it, in the JSON its stand-in writes down.
  (id, value) => JSON.stringify(`${id === "reasoning_effort" ? "model_reasoning_effort" : id}="${String(value)}"`),
);

const readLine = (line: object, turnId = "turn_1") => readStreamLine(codexAgent.readLine, JSON.stringify(line), turnId, 1);
const start = (changes?: RequestChanges) => turnProcess(codexAgent, turnRequest({ prompt: "Go", ...changes }));

/** Where the turn's tools would be served. */
const server = { url: "http://127.0.0.1:4321/mcp", token: "the-token", names: ["look_up", "note"], within: (env: Readonly<Record<string, string>>) => env, wasAsked: () => true };

describe("Codex's command", () => {
  it("starts a read-only conversation in its own home", () => {
    const { args, stdinText, env } = start();
    expect(args.join(" ")).toBe("exec --json --skip-git-repo-check --sandbox read-only -");
    expect(stdinText).toBe("Go");
    expect(env["CODEX_HOME"]).toMatch(/isolated\/\.codex$/);
  });

  it("is allowed the turn's tools and nothing more, and no argument holds their token", () => {
    const given = (conversation?: RequestChanges["conversation"]) => turnProcess(codexAgent, turnRequest({ conversation }), {}, server).args;
    const lent = [
      'url="http://127.0.0.1:4321/mcp"',
      'bearer_token_env_var="FACTORIFY_TOOLS_TOKEN"',
      'enabled_tools=["look_up","note"]',
      'default_tools_approval_mode="approve"',
      "required=true",
      "tool_timeout_sec=86400",
    ].flatMap((setting) => ["-c", `mcp_servers.factorify.${setting}`]);
    for (const conversation of [undefined, { nativeSessionId: "th_1" }]) {
      const without = start({ conversation }).args;
      expect(given(conversation)).toEqual([...without.slice(0, -1), ...lent, "-"]);
    }
  });

  // `codex exec` reads its key from CODEX_API_KEY only. Given in OPENAI_API_KEY, it was passed over for the ChatGPT account.
  it("pays with the operator's key at the operator's address, never with a key found on the machine", () => {
    const { args, env } = start({ setup: { apiKey: "user-key", baseUrl: "https://gateway.test/v1" }, env: { CODEX_API_KEY: "the-host-s" } });
    expect(env["CODEX_API_KEY"]).toBe("user-key");
    expect(args[args.indexOf('openai_base_url="https://gateway.test/v1"') - 1]).toBe("-c");
    expect(start({ env: { CODEX_API_KEY: "the-host-s" } }).env).not.toHaveProperty("CODEX_API_KEY");
  });

  it("takes a prompt that looks like a flag, or is longer than an argument may be", () => {
    for (const conversation of [undefined, { nativeSessionId: "th_1" }]) {
      const { args, stdinText } = start({ prompt: "--- A list", conversation });
      expect(args.at(-1)).toBe("-");
      expect(args).not.toContain("--- A list");
      expect(stdinText).toBe("--- A list");
    }
  });

  // A resume or fork turn dropped --sandbox read-only and --model, so it ran with whatever
  // the copied ~/.codex/config.toml said and the default model.
  it("keeps a resume or fork read-only, on the chosen model", () => {
    for (const fork of [false, true]) {
      const { args } = start({ model: "codex:gpt-5.5", conversation: { nativeSessionId: "th_1", fork } });
      expect(args.slice(0, 3)).toEqual(["exec", fork ? "fork" : "resume", "th_1"]);
      expect(args[args.indexOf('sandbox_mode="read-only"') - 1]).toBe("-c");
      expect(args[args.indexOf("--model") + 1]).toBe("gpt-5.5");
    }
  });
});

describe("Codex's sign-in", () => {
  it("tells a ChatGPT account from an API key, and from neither", async () => {
    const { host } = turnRequest();
    mkdirSync(join(host.home, ".codex"));
    const statusWith = (auth: object) => {
      writeFileSync(join(host.home, ".codex", "auth.json"), JSON.stringify(auth));
      return codexProvider.signIn ? Effect.runPromise(codexProvider.signIn.status(host)) : undefined;
    };
    expect(await statusWith({ OPENAI_API_KEY: null, tokens: { access_token: "a" } })).toEqual({ oauthStatus: "authenticated", oauthAccount: "ChatGPT OAuth" });
    expect(await statusWith({ auth_mode: "apikey", OPENAI_API_KEY: "sk-1", tokens: null })).toEqual({ oauthStatus: "authenticated", oauthAccount: "An API key, which is billed" });
    expect(await statusWith({ OPENAI_API_KEY: null, tokens: null })).toEqual({ oauthStatus: "unauthenticated", oauthAccount: null });
  });
});

describe("Codex's output", () => {
  it("reads a usage limit in a failed turn", () => {
    const out = readLine({ type: "turn.failed", error: { message: "You have hit your usage limit." } });
    expect(out).toMatchObject({ rateLimited: true });
    expect(out.errorMessage).toContain("usage limit");
    expect(out.events[0]?.status).toBe("failed");
  });

  // Codex numbers its items item_0, item_1, ... afresh in every run. Used as-is, the second
  // run's items hit the stream table's primary key (500, dropped by the worker) and a later
  // turn in the same run overwrote the earlier turn's items.
  it("scopes item ids to the turn so they never collide across turns or runs", () => {
    const line = { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Done." } };
    expect(readLine(line, "turn_a").events.map((ev) => ev.itemId)).toEqual(["turn_a_item_0"]);
    expect(readLine(line, "turn_b").events.map((ev) => ev.itemId)).toEqual(["turn_b_item_0"]);
    for (const type of ["reasoning", "command_execution"] as const) {
      const { events } = readLine({ type: "item.started", item: { id: "item_3", type, text: "x", command: "ls" } }, "turn_c");
      expect(events.map((ev) => ev.itemId)).toEqual(["turn_c_item_3"]);
    }
  });

  it("drops a field of an unexpected type instead of discarding the line", () => {
    const out = readLine({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Hi", exit_code: "n/a" }, usage: "unknown" });
    expect(out.finalAssistantText).toBe("Hi");
    expect(out.events.map((ev) => ev.itemType)).toEqual(["message_delta"]);
  });

  // Codex's input_tokens already include cached_input_tokens (OpenAI usage semantics), so
  // adding them again doubled the context usage shown for every cached turn.
  it("counts cached input once", () => {
    const out = readLine({ type: "turn.completed", usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122 } });
    expect(out.events).toMatchObject([{ itemType: "token_usage", usedTokens: 24763 + 122, cachedTokens: 24448 }]);
  });
});
