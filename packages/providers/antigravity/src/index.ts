/** Antigravity: `agy --output-format stream-json`. */
import { existsSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { chosenModel, REASONING_LEVELS, reasoningOption, type SignInStatus } from "@factorify/provider-core";
import { type CliAgent, cliProvider, leadsToDesktop, makeIsolatedHome, type QuickAnswer } from "@factorify/provider-core/node";
import { Effect } from "effect";
import { antigravityInfo } from "./info";
import { readLimits } from "./limits";
import { readLine } from "./lines";

const EFFORT = "effort";

/** Link the entries of a settings folder into the isolated home, except links into ~/Desktop. */
const linkEntries = (from: string, to: string): void => {
  if (!existsSync(from)) return;
  try {
    for (const entry of readdirSync(from)) {
      const source = join(from, entry);
      const target = join(to, entry);
      if (entry === "GEMINI.md" || entry === "config" || existsSync(target) || leadsToDesktop(source)) continue;
      symlinkSync(source, target);
    }
  } catch {
    // Ignore unreadable entries
  }
};

/** Who is signed in, as `agy login --status` says: "Signed in as me@example.com (Google OAuth)." */
export const readStatus = ({ code, stdout, stderr }: QuickAnswer): SignInStatus => {
  const account = /^Signed in as (.+?)(?: \([^()]*\))?\.?$/mu.exec(stdout.trim())?.[1];
  if (code === 0 && account !== undefined) return { oauthStatus: "authenticated", oauthAccount: account };
  return { oauthStatus: /not signed in/iu.test(stderr) ? "unauthenticated" : "unknown", oauthAccount: null };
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
  limits: { start: { args: ["usage", "--json"] }, read: readLimits },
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
    // Without the flag it waits for a browser on the worker's own machine, and never reads the code that a person pastes.
    loginArgs: ["login", "--no-browser"],
    hosts: ["google.com"],
    command: "agy login",
    status: (_host, run) => Effect.map(run(["login", "--status"]), readStatus),
  },
};

export const antigravityProvider = cliProvider(antigravityAgent);
