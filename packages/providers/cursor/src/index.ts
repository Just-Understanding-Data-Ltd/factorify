/** Cursor: `cursor-agent acp` (https://cursor.com/docs/cli/acp). */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type AcpAgent, acpProvider } from "@factorify/provider-acp";
import type { SignInStatus } from "@factorify/provider-core";
import { Effect } from "effect";
import { cursorInfo } from "./info";

/** `cursor-agent status` answers in words, and says "Logged in" even when the service would not confirm it. */
export const readStatus = (stdout: string): SignInStatus => {
  if (/not logged in/i.test(stdout)) return { oauthStatus: "unauthenticated", oauthAccount: null };
  const account = /logged in as (?:user id )?(\S+)/i.exec(stdout)?.[1];
  return account ? { oauthStatus: "authenticated", oauthAccount: account } : { oauthStatus: "unknown", oauthAccount: null };
};

const cursorAgent: AcpAgent = {
  info: cursorInfo,
  bin: "cursor-agent",
  args: ["acp"],
  homeVariable: "CURSOR_CONFIG_DIR",
  keyVariable: "CURSOR_API_KEY",
  authMethodId: "cursor_login",
  // Its default mode edits files and runs allowed commands without asking.
  safeguards: [{ id: "mode", value: "ask" }],
  // In that mode it sees the tools of a server and cannot call them: it would answer without them, as if it had looked.
  tools: { by: "messages" },
  signIn: {
    loginArgs: ["login"],
    hosts: ["cursor.com"],
    command: "cursor-agent login",
    status: (_host, run) => run(["status"]).pipe(Effect.map(({ stdout }) => readStatus(stdout))),
  },
  // Only its settings move. The sign-in is in the user's Keychain or home, where it stays.
  isolateHome: (_realHome, isolatedHome) => {
    const settings = join(isolatedHome, ".cursor");
    mkdirSync(settings, { recursive: true });
    return { env: { CURSOR_CONFIG_DIR: settings } };
  },
};

export const cursorProvider = acpProvider(cursorAgent);
