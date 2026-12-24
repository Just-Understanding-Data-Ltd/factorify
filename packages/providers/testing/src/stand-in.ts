import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SessionConfigOption, SessionUpdate } from "@agentclientprotocol/sdk";
import type { ModelInfo, SDKControlInitializeResponse, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderInstance, ProviderSetup } from "@factorify/provider-core";
import { isAlive } from "@factorify/provider-core/node";
import { Schema } from "effect";
import type { AcpPlan, WrittenPlan } from "./acp-plan";
import type { FakeFile } from "./fake-record";
import type { TalkPlan } from "./talk-plan";

export type { SessionConfigOption, SessionUpdate, ToolCallUpdate } from "@agentclientprotocol/sdk";

/** What the agent does with a turn. */
export type Scene =
  /** Answers ANSWER. */
  | "answers"
  /** Calls the tool in GIVEN_TOOL with its input, and answers what the tool told it. */
  | "uses a tool"
  /** Reports that SOMETHING_BROKE. */
  | "fails"
  | "is rate limited"
  | "is signed out"
  /** Answers ANSWER among output that makes no sense. */
  | "answers among garbage"
  /** Ends well without a word. */
  | "says nothing"
  /** Starts on an answer and a helper program, and never ends. */
  | "hangs";

export const ANSWER = "Hello there";
export const SOMETHING_BROKE = "Something broke";
/** What the agent calls when it uses a tool. */
export const GIVEN_TOOL = { name: "look_up_price", input: { sku: "A1" } };

/** A program or a server in the place of the real agent. */
export interface StandIn {
  /** What makes a provider use it. */
  readonly setup: ProviderSetup;
  /** Everything it was given, as text; empty when it was never started. */
  readonly seen: () => string;
  readonly isRunning: () => boolean;
  /** How often it was started or called. */
  readonly starts: () => number;
  /** The server of its turn's tools, as the agent found it; undefined when it found none. Left out for an agent whose calls we make for it. */
  readonly toolServer?: () => { readonly url: string; readonly token: string } | undefined;
  /** Leaves what an earlier turn on the same machine would have, such as a sign-in that the provider keeps. */
  readonly prepare?: (instance: ProviderInstance) => void;
}

const decodeServer = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ url: Schema.String, token: Schema.String })));

/** A program at `dir`/`name` that runs a fake with what was written for it: one of those here, or another by its full path. */
export const program = (dir: string, fake: string, files: Readonly<Partial<Record<FakeFile, string>>>, name = "agent"): StandIn => {
  const binaryPath = join(dir, name);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  // For fake-agent.sh to find beside it.
  writeFileSync(join(dir, "node"), `${process.execPath}\n`);
  symlinkSync(resolve(import.meta.dirname, fake), join(dir, "fake.ts"));
  symlinkSync(join(import.meta.dirname, "fake-agent.sh"), binaryPath);
  const read = (file: "seen" | "pids" | "server") => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "");
  return {
    setup: { binaryPath },
    seen: () => read("seen"),
    starts: () => read("seen").split("\n").filter((line) => line.startsWith('{"args":')).length,
    isRunning: () => read("pids").split("\n").some((pid) => pid !== "" && isAlive(Number(pid))),
    toolServer: () => read("server").trimEnd().split("\n").filter(Boolean).map((line) => decodeServer(line)).at(-1),
  };
};

export interface Recording {
  readonly lines: ReadonlyArray<object>;
  readonly stderr?: string;
  readonly exitCode?: number;
}

/** What a program that runs once per turn prints in each scene. */
export type CliRecordings = Readonly<Record<"answers" | "fails" | "is rate limited" | "is signed out", Recording>> & {
  /** Left out for a program that cannot be given tools. ANSWER stands for what the tool told it. */
  readonly "uses a tool"?: Recording;
};

const GARBAGE = ["\u0000\u0007not json", '{"type":"assistant","message":', "null", "42", '{"type":7,"message":[{}],"result":[],"error":3}', "{}"];

/** Stand in for a program that runs once per turn. */
export const cliStandIn =
  (recordings: CliRecordings) =>
  (scene: Scene, dir: string): StandIn => {
    const recording: Recording =
      scene === "says nothing" ? { lines: [] } : scene === "hangs" || scene === "answers among garbage" ? recordings.answers : (recordings[scene] ?? { lines: [] });
    const printed = recording.lines.map((line) => JSON.stringify(line));
    return program(dir, "fake-cli.ts", {
      lines: (scene === "answers among garbage" ? printed.flatMap((line) => [...GARBAGE, line]) : printed).map((line) => `${line}\n`).join(""),
      stderr: recording.stderr ?? "",
      exitCode: String(recording.exitCode ?? 0),
      ...(scene === "hangs" ? { hangs: "" } : {}),
      ...(scene === "uses a tool" ? { tool: JSON.stringify(GIVEN_TOOL) } : {}),
    });
  };

/** What a program that is talked to answers each command with, by the command's `type`. */
export interface Talk extends Omit<TalkPlan, "answers"> {
  readonly answers: Readonly<Record<string, ReadonlyArray<object>>>;
}

/** Stand in for a program that is talked to in JSON lines while its turn runs. */
export const talkingStandIn =
  (talks: Readonly<Record<Exclude<Scene, "answers among garbage">, Talk>>) =>
  (scene: Scene, dir: string): StandIn => {
    const isGarbled = scene === "answers among garbage";
    const { answers, ...talk } = talks[isGarbled ? "answers" : scene];
    const printed = Object.entries(answers).map(([type, lines]): readonly [string, ReadonlyArray<string>] => [
      type,
      lines.flatMap((line) => [...(isGarbled ? GARBAGE : []), JSON.stringify(line)]),
    ]);
    return program(dir, "fake-talk.ts", {
      plan: JSON.stringify({ ...talk, answers: Object.fromEntries(printed) } satisfies TalkPlan),
      ...(scene === "uses a tool" ? { tool: JSON.stringify(GIVEN_TOOL) } : {}),
    });
  };

interface ClaudeRecording extends Recording {
  readonly lines: ReadonlyArray<SDKMessage>;
}
const introduction = (models: ReadonlyArray<ModelInfo>): string =>
  JSON.stringify({ commands: [], agents: [], output_style: "default", available_output_styles: [], account: {}, models: [...models] } satisfies SDKControlInitializeResponse);

/** Stand in for Claude Code, as its vendor's SDK starts it. Without `usage` it is one that cannot tell its limits. */
export const claudeStandIn =
  (recordings: Readonly<Record<keyof CliRecordings, ClaudeRecording>>, models: ReadonlyArray<ModelInfo>, usage?: object) =>
  (scene: Scene, dir: string): StandIn => {
    const { lines, stderr = "", exitCode = 0 }: ClaudeRecording =
      scene === "says nothing" ? { lines: [] } : scene === "hangs" || scene === "answers among garbage" ? recordings.answers : recordings[scene];
    // One that hangs never comes to a result.
    const printed = lines.filter(({ type }) => scene !== "hangs" || type !== "result").map((line) => `${JSON.stringify(line)}\n`);
    return program(dir, "fake-claude.ts", {
      lines: printed.flatMap((line) => [...(scene === "answers among garbage" ? GARBAGE.map((odd) => `${odd}\n`) : []), line]).join(""),
      stderr,
      exitCode: String(exitCode),
      introduction: introduction(models),
      ...(usage ? { usage: JSON.stringify(usage) } : {}),
      ...(scene === "hangs" ? { hangs: "" } : {}),
      ...(scene === "uses a tool" ? { tool: JSON.stringify(GIVEN_TOOL) } : {}),
    });
  };

/**
 * Put a `claude` in `dir` that is not signed in and carries out these lines of sh for a prompt, which
 * they read from their input. What they print is what Claude Code says: a message of the SDK's a line.
 */
export const fakeClaude = (dir: string, script: ReadonlyArray<string>, models: ReadonlyArray<ModelInfo> = []): StandIn =>
  program(dir, "fake-claude.ts", { script: script.join("\n"), introduction: introduction(models) }, "claude");

const say = (text: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } });
const ANSWERING: ReadonlyArray<SessionUpdate> = [
  { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking it over" } },
  { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read notes.md", kind: "read", status: "pending" },
  { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
  say("Hello "),
  say("there"),
  { sessionUpdate: "usage_update", used: 1200, size: 200_000, cost: { amount: 0.02, currency: "USD" } },
];
const select = (id: string, category: string | undefined, ...values: ReadonlyArray<string>): SessionConfigOption => ({
  id,
  name: id,
  type: "select",
  ...(category ? { category } : {}),
  currentValue: values[0] ?? "",
  options: values.map((value) => ({ value, name: value })),
});
/** Settings that no turn may ever be offered, though the agent has them. */
export const FORBIDDEN_SETTINGS: ReadonlyArray<SessionConfigOption> = [
  select("access", "mode", "ask", "full"),
  select("environment", undefined, "none", "all"),
  { id: "auto_approve", name: "Auto-approve", category: "model_config", type: "boolean", currentValue: false },
];
const ACP_MODELS: AcpPlan["models"] = {
  "model-a": [select("effort", "thought_level", "low", "high"), { id: "fast", name: "Fast", category: "speed", type: "boolean", currentValue: false }, ...FORBIDDEN_SETTINGS],
  "model-b": [select("effort", "thought_level", "off", "max"), select("context", "model_config", "200k", "1m"), ...FORBIDDEN_SETTINGS],
};

/** What an agent of this kind sees of a setting. */
export const acpSetting = (id: string, value: string | boolean): string => `"configId":"${id}","value":${JSON.stringify(value)}`;

const PROMPT_ENDS: Readonly<Record<Scene, Partial<AcpPlan>>> = {
  answers: {},
  "uses a tool": {},
  "answers among garbage": { garbled: true },
  fails: { updates: [], ends: { error: { code: -32603, message: "Internal error", data: SOMETHING_BROKE } } },
  "is rate limited": { updates: [], ends: { error: { code: -32603, message: "Internal error", data: "429: rate limit exceeded" } } },
  "is signed out": { opening: { code: -32000, message: "Authentication required" } },
  "says nothing": { updates: [] },
  hangs: { ends: "when cancelled" },
};

/**
 * Stand in for a program that speaks the Agent Client Protocol. `plan` is what is particular to it, or
 * to one test, and `odd` replaces parts of it with what the protocol does not have.
 */
export const acpStandIn =
  (plan: Partial<AcpPlan> = {}, odd: Partial<WrittenPlan> = {}) =>
  (scene: Scene, dir: string): StandIn =>
    program(dir, "fake-acp.ts", {
      ...(scene === "uses a tool" ? { tool: JSON.stringify(GIVEN_TOOL) } : {}),
      plan: JSON.stringify({ ...({
        protocolVersion: 1,
        capabilities: { loadSession: true, mcpCapabilities: { http: true } },
        session: {},
        settings: [],
        models: ACP_MODELS,
        terse: false,
        stubborn: false,
        wantsAuthentication: false,
        firstUpdates: [],
        updates: ANSWERING,
        asks: [],
        toolAsk: { toolCall: { title: `factorify: ${GIVEN_TOOL.name}`, kind: "other" } },
        garbled: false,
        ends: { stopReason: "end_turn" },
        ...PROMPT_ENDS[scene],
        ...plan,
      } satisfies AcpPlan), ...odd }),
    });
