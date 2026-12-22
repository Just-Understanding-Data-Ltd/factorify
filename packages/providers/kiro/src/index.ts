/** Kiro: `kiro-cli acp` (https://kiro.dev/docs/cli/acp/). */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type AcpAgent, acpProvider } from "@tx-agent-kit/provider-acp";
import type { SignInStatus } from "@tx-agent-kit/provider-core";
import { Effect, Option, Schema } from "effect";
import { kiroInfo } from "./info";

const decodeAccount = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ accountType: Schema.optional(Schema.NullOr(Schema.String)), email: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
);

/** `kiro-cli whoami --format json`: JSON on the first line, and for some accounts plain text after it. */
export const readStatus = (code: number, stdout: string): SignInStatus => {
  if (code !== 0) return { oauthStatus: stdout.includes('"account":null') ? "unauthenticated" : "unknown", oauthAccount: null };
  const account = Option.getOrUndefined(decodeAccount(stdout.trimStart().split("\n", 1)[0]));
  return { oauthStatus: "authenticated", oauthAccount: account?.email ?? account?.accountType ?? null };
};

export const kiroAgent: AcpAgent = {
  info: kiroInfo,
  bin: "kiro-cli",
  // Only the v3 engine has the "autopilot" setting. With "cli", Kiro keeps its access tokens to itself.
  args: ["acp", "--agent-engine=v3", "--auth-method=cli"],
  images: true,
  tools: false,
  homeVariable: "KIRO_HOME",
  keyVariable: "KIRO_API_KEY",
  // A Kiro session starts on autopilot, which asks nobody.
  safeguards: [{ id: "autopilot", value: "off" }],
  signIn: {
    loginArgs: ["login", "--license", "free", "--use-device-flow"],
    hosts: ["kiro.dev", "awsapps.com"],
    command: "kiro-cli login",
    status: (_host, run) => run(["whoami", "--format", "json"]).pipe(Effect.map(({ code, stdout }) => readStatus(code, stdout))),
  },
  // Only its settings, agents and conversations move. The sign-in stays in the user's home.
  isolateHome: (_realHome, isolatedHome) => {
    const settings = join(isolatedHome, ".kiro");
    mkdirSync(settings, { recursive: true });
    return { env: { KIRO_HOME: settings } };
  },
};

export const kiroProvider = acpProvider(kiroAgent);
