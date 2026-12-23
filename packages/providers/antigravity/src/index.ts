/** Antigravity: `agy --output-format stream-json`. */
import { existsSync, lstatSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { chosenModel, REASONING_LEVELS, reasoningOption } from "@factorify/provider-core";
import { type CliAgent, cliProvider, installedStatus, makeIsolatedHome } from "@factorify/provider-core/node";
import { antigravityInfo } from "./info";
import { readLine } from "./lines";

const EFFORT = "effort";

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
  capabilities: { resume: true, fork: false, tools: false },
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
  readLine,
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
