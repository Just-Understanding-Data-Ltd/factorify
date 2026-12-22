/** Antigravity: `agy --output-format stream-json`. */
import { existsSync, lstatSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentLine,
  chosenModel,
  classifyToolType,
  type LineEvents,
  messageEvent,
  REASONING_LEVELS,
  reasoningOption,
  usageEvents,
} from "@tx-agent-kit/provider-core";
import { type CliAgent, cliProvider, installedStatus, makeIsolatedHome } from "@tx-agent-kit/provider-core/node";
import { antigravityInfo } from "./info";

const EFFORT = "effort";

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

export const antigravityAgent: CliAgent = {
  info: antigravityInfo,
  // Its tool servers are listed in one settings file for all turns, which can hold neither a turn's own address nor its token.
  capabilities: { resume: true, fork: false, models: true, tools: false },
  bin: "agy",
  homeVariable: undefined,
  chosenModel: (model) => chosenModel(model, /^(?:acp|agy|gemini):/, "gemini-2.5-pro"),
  // agy lists its models only as text for a person, without their settings. Its --effort takes these for all of them.
  fallbackOptions: [
    reasoningOption(EFFORT, "Effort", REASONING_LEVELS.flatMap((id) => (id === "minimal" ? [] : [{ id }]))),
  ],
  turn: ({ model, settings, prompt, nativeSessionId, fork }) => ({
    args: [
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      ...(model === undefined ? [] : ["--model", model]),
      ...(settings[EFFORT] === undefined ? [] : ["--effort", String(settings[EFFORT])]),
      // agy cannot copy a conversation, so a fork starts a new one.
      ...(nativeSessionId && !fork ? ["--conversation", nativeSessionId] : []),
      `--print=${prompt}`,
    ],
  }),
  apiKeyEnv: (apiKey) => ({ GEMINI_API_KEY: apiKey }),
  readLine: (line, turnId, seq) => {
    if (line.event === "step_update" && line.step_update) return readStep(line.step_update, turnId, seq);
    if (line.event !== "result" || typeof line.result !== "object") return undefined;
    const text = line.result.response?.trim();
    const usage = usageEvents(turnId, line.result.usage);
    // Older versions exit 0 after an error, with what had been said as the response.
    const failed = line.result.status === "ERROR" ? { turnFailed: true, errorMessage: line.result.error ?? "The agent ended with an error" } : {};
    return text ? { ...failed, finalAssistantText: text, events: [messageEvent(turnId, text, { done: true }), ...usage] } : { ...failed, events: usage };
  },
  isolateHome: (realHome, isolatedHome) => {
    makeIsolatedHome(realHome, isolatedHome, [".gemini"]);
    for (const folder of [".gemini", ".config"]) linkEntries(join(realHome, folder), join(isolatedHome, folder));
    return { env: { HOME: isolatedHome } };
  },
  signIn: {
    loginArgs: ["login"],
    hosts: ["google.com"],
    command: "agy login",
    status: installedStatus("agy"),
  },
};

export const antigravityProvider = cliProvider(antigravityAgent);
