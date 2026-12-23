import { join } from "node:path";
import { Effect } from "effect";
import type { AgentProcess, ProviderHost, ProviderSetup, ProviderSignIn, SignInStatus } from "./contract";
import { type QuickAnswer, quickCommand } from "./process";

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
  "FACTORIFY_SECRETS_KEY",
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

/** The environment and folders of an agent that must not touch the user's own home. */
export interface IsolatedHome {
  readonly env: Readonly<Record<string, string>>;
  readonly sessionDir?: string;
  /** The file that connects the agent to the tools of a turn, when it needs one. */
  readonly toolConfig?: string;
}

/** What decides the environment an agent's program gets. */
export interface AgentVariables {
  /** The variable that points the program at another settings folder (a provider's homePath). */
  readonly homeVariable: string | undefined;
  readonly apiKeyEnv: (apiKey: string, baseUrl: string | undefined) => Readonly<Record<string, string>>;
}

/** The key the operator configured, or undefined when it is blank. */
export const configuredKey = ({ apiKey }: ProviderSetup): string | undefined => apiKey?.trim() || undefined;

/** For a provider whose agent has no setting for another address: without this, a key meant for a gateway would go to the vendor. */
export const noOtherAddress = (displayName: string, setup: ProviderSetup): string | undefined =>
  configuredKey(setup) !== undefined && setup.baseUrl?.trim() ? `${displayName} uses its key at its vendor's own address only: remove the base URL` : undefined;

/** A folder as a person wrote it. "~" is the home of whoever runs the worker: nobody at the workbench can know where that is. */
export const folderAt = (path: string, home: string | undefined): string =>
  home !== undefined && (path === "~" || path.startsWith("~/")) ? join(home, path.slice(1)) : path;

const settingsFolder = ({ homeVariable }: Pick<AgentVariables, "homeVariable">, { homePath }: ProviderSetup, home: string | undefined) =>
  homePath && homeVariable ? { [homeVariable]: folderAt(homePath, home) } : {};

/**
 * The environment one turn runs in. A provider's key is passed only when the operator configured one:
 * a key found in the machine's environment was not given to Factorify, and using it would cost money.
 */
export const agentEnvironment = (
  variables: AgentVariables,
  setup: ProviderSetup,
  hostEnv: ProviderHost["env"],
  isolated: IsolatedHome | undefined,
): Readonly<Record<string, string>> => {
  const apiKey = configuredKey(setup);
  const unasked = Object.fromEntries(Object.keys(variables.apiKeyEnv("", undefined)).map((name) => [name, undefined]));
  return {
    ...buildSanitizedOAuthEnv({ ...hostEnv, ...unasked }),
    ...isolated?.env,
    ...settingsFolder(variables, setup, hostEnv["HOME"]),
    ...(apiKey ? variables.apiKeyEnv(apiKey, setup.baseUrl) : {}),
  };
};

/** Run one of the agent's own commands briefly and return its exit code and output. */
export type QuickCommand = (args: ReadonlyArray<string>) => Effect.Effect<QuickAnswer>;

/** How an agent's own program signs in. */
export interface ProgramSignIn {
  /** Absent when signing in asks questions that only a person at the machine can answer. */
  readonly loginArgs?: ReadonlyArray<string>;
  readonly hosts: ReadonlyArray<string>;
  readonly command: string;
  readonly status: (host: ProviderHost, run: QuickCommand) => Effect.Effect<SignInStatus>;
}

export const programSignIn = (bin: string, homeVariable: string | undefined, signIn: ProgramSignIn): ProviderSignIn => {
  const { loginArgs, hosts, command, status } = signIn;
  return {
    hosts,
    command,
    status: (host) => status(host, (args) => quickCommand(bin, args, buildSanitizedOAuthEnv(host.env))),
    ...(loginArgs === undefined
      ? {}
      : {
          login: (setup, host): AgentProcess => ({
            bin: setup.binaryPath || bin,
            args: loginArgs,
            env: {
              ...buildSanitizedOAuthEnv(host.env),
              // The sign-in page is opened by the operator's browser, not on the worker.
              BROWSER: "echo",
              NO_OPEN_BROWSER: "1",
              ...settingsFolder({ homeVariable }, setup, host.home),
            },
          }),
        }),
  };
};

/** For a program with no harmless way to ask whether it is signed in: a working one is installed, no more. */
export const installedStatus =
  (bin: string): ProgramSignIn["status"] =>
  (_host, run) =>
    run(["--version"]).pipe(
      Effect.map(
        ({ code, stdout }): SignInStatus =>
          code === 0
            ? { oauthStatus: "unknown", oauthAccount: `${bin} ${stdout.trim()} installed (sign-in not checked)` }
            : { oauthStatus: "unauthenticated", oauthAccount: null },
      ),
    );
