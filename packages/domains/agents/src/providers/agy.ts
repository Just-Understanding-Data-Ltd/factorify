/** Antigravity: `agy --output-format stream-json`. */
import { existsSync, lstatSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { makeIsolatedHome } from "./files";
import { chosenModel, type CliAgentProvider, type SignInStatus } from "./provider";
import { type AgentLine, classifyToolType, type LineEvents, messageEvent, usageEvents } from "./stream-line";

const readStep = (step: NonNullable<AgentLine["step_update"]>, turnId: string, seq: number): LineEvents => {
  const done = step.state === "DONE";
  if (step.step_type === "agent_response") {
    const usage = usageEvents(turnId, step.usage);
    return step.text_delta
      ? { assistantDelta: step.text_delta, events: [messageEvent(turnId, step.text_delta, { append: true, done }), ...usage] }
      : { events: usage };
  }
  if (step.thought_delta) {
    return {
      events: [
        {
          itemId: `${turnId}_think`,
          itemType: "reasoning",
          status: done ? "completed" : "inProgress",
          title: "Thinking",
          detailText: step.thought_delta,
          appendDelta: true,
        },
      ],
    };
  }
  if (!step.tool_name) return { events: [] };
  return {
    events: [
      {
        itemId: `${turnId}_tool_${step.step_index ?? seq}`,
        itemType: classifyToolType(step.tool_name),
        status: done ? "completed" : "inProgress",
        title: step.tool_name,
        detailText: step.text_delta ?? "",
      },
    ],
  };
};

/** Link the entries of a settings folder into the isolated home, except links into ~/Desktop. */
const linkEntries = (from: string, to: string): void => {
  if (!existsSync(from)) return;
  try {
    for (const entry of readdirSync(from)) {
      const source = join(from, entry);
      const target = join(to, entry);
      if (entry === "GEMINI.md" || entry === "config" || existsSync(target)) continue;
      if (lstatSync(source).isSymbolicLink() && readlinkSync(source).includes("/Desktop/")) continue;
      symlinkSync(source, target);
    }
  } catch {
    // Ignore unreadable entries
  }
};

export const agyProvider: CliAgentProvider = {
  kind: "cli",
  protocol: "acp",
  providerId: "agy",
  displayName: "Antigravity (agy)",
  defaultModel: "auto",
  bin: "agy",
  loginArgs: ["login"],
  homeVariable: undefined,
  turn: ({ model, prompt, nativeSessionId, fork }) => {
    const chosen = chosenModel(model, /^(?:acp|agy|gemini):/, "gemini-2.5-pro");
    return {
      args: [
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        ...(chosen === undefined ? [] : ["--model", chosen]),
        // agy cannot copy a conversation, so a fork starts a new one.
        ...(nativeSessionId && !fork ? ["--conversation", nativeSessionId] : []),
        `--print=${prompt}`,
      ],
    };
  },
  apiKeyEnv: (apiKey) => ({ GEMINI_API_KEY: apiKey }),
  readLine: (line, turnId, seq) => {
    if (line.event === "step_update" && line.step_update) return readStep(line.step_update, turnId, seq);
    if (line.event !== "result" || typeof line.result !== "object") return undefined;
    const text = line.result.response?.trim();
    const usage = usageEvents(turnId, line.result.usage);
    return text ? { finalAssistantText: text, events: [messageEvent(turnId, text, { done: true }), ...usage] } : { events: usage };
  },
  isolateHome: (realHome, isolatedHome) => {
    makeIsolatedHome(realHome, isolatedHome, [".gemini"]);
    for (const folder of [".gemini", ".config"]) linkEntries(join(realHome, folder), join(isolatedHome, folder));
    return { env: { HOME: isolatedHome } };
  },
  // agy has no sign-in status command: a working program says it is installed, not signed in.
  signInStatus: (_home, run) =>
    run("agy", ["--version"]).pipe(
      Effect.map(
        ({ code, stdout }): SignInStatus =>
          code === 0
            ? { oauthStatus: "unknown", oauthAccount: `agy ${stdout.trim()} installed (sign-in not checked)` }
            : { oauthStatus: "unauthenticated", oauthAccount: null },
      ),
    ),
};
