/**
 * The agents Factorify can run, one file each. Nothing outside this folder names a CLI, its flags,
 * its environment or its output format.
 */
import type { AgentProtocolKind } from "../protocol";
import { agyProvider } from "./agy";
import { claudeProvider } from "./claude";
import { codexProvider } from "./codex";
import { openAiCompatProvider } from "./openai-compat";
import { piProvider } from "./pi";
import type { AgentProvider, AgentTurnRequest, CliAgentProvider, IsolatedHome } from "./provider";
import { type NormalizedLineOutput, readStreamLine } from "./stream-line";

export type { AgentProvider, CliAgentProvider, HttpAgentProvider, QuickCommand, SignInStatus } from "./provider";
export type { NormalizedLineOutput, NormalizedStreamEvent } from "./stream-line";
export { type ChatMessage, type ChatTurnResult, runChatTurn } from "./openai-compat";
export { safeCopyIfNotDesktop } from "./files";

const BY_PROTOCOL = {
  "claude-agent-rpc": claudeProvider,
  "codex-app-server": codexProvider,
  acp: agyProvider,
  "pi-rpc": piProvider,
  "openai-compat": openAiCompatProvider,
} satisfies Record<AgentProtocolKind, AgentProvider>;

/** Every built-in provider, in the order they are shown. */
export const AGENT_PROVIDERS: ReadonlyArray<AgentProvider> = Object.values(BY_PROTOCOL);

export const CLI_AGENT_PROVIDERS: ReadonlyArray<CliAgentProvider> = AGENT_PROVIDERS.filter((provider) => provider.kind === "cli");

/** The provider that speaks a protocol; undefined for a protocol Factorify does not know. */
export const findAgentProvider = (protocol: string): AgentProvider | undefined =>
  AGENT_PROVIDERS.find((provider) => provider.protocol === protocol);

/** The provider with this id, as a factory's arm or stage names it. */
export const agentProviderById = (providerId: string): AgentProvider | undefined =>
  AGENT_PROVIDERS.find((provider) => provider.providerId === providerId);

/** Variables an agent or login CLI must never inherit. */
const HOST_VARIABLES_TO_STRIP = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "ELECTRON_RUN_AS_NODE",
  // The worker's and control plane's own credentials: an agent must never see or reuse them.
  "FACTORIFY_WORKER_TOKEN",
  "FACTORIFY_OPERATOR_TOKEN",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "ELEVENLABS_API_KEY",
  "RESEND_API_KEY",
]);

/** The host's environment without its Anthropic keys, nested session variables and Factorify's own secrets. */
export const buildSanitizedOAuthEnv = (
  baseEnv: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(baseEnv).flatMap(([name, value]) => (value === undefined || HOST_VARIABLES_TO_STRIP.has(name) ? [] : [[name, value]])),
  );

/** How one provider is set up: what the operator configured for it, and the isolated home it runs in. */
export interface ProviderSetup {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly homePath?: string | undefined;
  readonly binaryPath?: string | undefined;
  readonly isolatedHome?: IsolatedHome | undefined;
}

export interface AgentProcess {
  readonly bin: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly stdinText?: string;
}

/**
 * The process that runs one turn. A provider's key is passed only when the operator configured one,
 * and never one found in the host's environment.
 */
export const agentProcess = (
  provider: CliAgentProvider,
  setup: ProviderSetup,
  request: Omit<AgentTurnRequest, "apiKey" | "sessionDir">,
  baseEnv: Readonly<Record<string, string | undefined>>,
): AgentProcess => {
  const apiKey = setup.apiKey?.trim() || undefined;
  return {
    bin: setup.binaryPath || provider.bin,
    ...provider.turn({ ...request, apiKey, sessionDir: setup.isolatedHome?.sessionDir }),
    env: {
      ...buildSanitizedOAuthEnv(baseEnv),
      ...setup.isolatedHome?.env,
      ...(setup.homePath && provider.homeVariable ? { [provider.homeVariable]: setup.homePath } : {}),
      ...(apiKey ? provider.apiKeyEnv(apiKey, setup.baseUrl) : {}),
    },
  };
};

/** The process that signs a provider in. */
export const loginProcess = (
  provider: CliAgentProvider,
  setup: Pick<ProviderSetup, "homePath" | "binaryPath">,
  baseEnv: Readonly<Record<string, string | undefined>>,
): AgentProcess => ({
  bin: setup.binaryPath || provider.bin,
  args: provider.loginArgs,
  env: {
    ...buildSanitizedOAuthEnv(baseEnv),
    // The sign-in page is opened by the operator's browser, not on the worker.
    BROWSER: "echo",
    ...(setup.homePath && provider.homeVariable ? { [provider.homeVariable]: setup.homePath } : {}),
  },
});

/** Read one line of a provider's output as stream events. */
export const readAgentLine = (provider: CliAgentProvider, line: string, turnId: string, seq: number): NormalizedLineOutput =>
  readStreamLine(provider.readLine, line, turnId, seq);
