import type { Effect } from "effect";
import type { AgentProtocolKind } from "../protocol";
import type { AgentLine, LineEvents } from "./stream-line";

/** One turn of an agent, whichever program or service runs it. */
export interface AgentTurnRequest {
  readonly model: string;
  readonly prompt: string;
  /** The provider's own id for the conversation to continue; absent to start one. */
  readonly nativeSessionId?: string | undefined;
  /** Continue a copy of that conversation, leaving the original as it is. */
  readonly fork?: boolean | undefined;
  /** A key the operator configured for this provider; absent to use the CLI's own login. */
  readonly apiKey?: string | undefined;
  /** The provider's session folder inside an isolated home, when it keeps one. */
  readonly sessionDir?: string | undefined;
}

export interface TurnCommand {
  readonly args: ReadonlyArray<string>;
  readonly stdinText?: string;
}

/** The environment and folders of an agent that must not touch the user's own home. */
export interface IsolatedHome {
  readonly env: Readonly<Record<string, string>>;
  readonly sessionDir?: string;
}

export interface SignInStatus {
  readonly oauthStatus: "authenticated" | "unauthenticated" | "unknown";
  readonly oauthAccount: string | null;
}

/** Run a program briefly and return its exit code and output. */
export type QuickCommand = (bin: string, args: ReadonlyArray<string>) => Effect.Effect<{ readonly code: number; readonly stdout: string }>;

interface ProviderIdentity {
  readonly protocol: AgentProtocolKind;
  /** The id of the built-in provider that uses it. */
  readonly providerId: string;
  readonly displayName: string;
  readonly defaultModel: string;
}

/**
 * An agent driven through its command-line program. Everything Factorify knows about one CLI is in
 * its provider: to support another, add a file here and list it in ./index.ts.
 */
export interface CliAgentProvider extends ProviderIdentity {
  readonly kind: "cli";
  readonly bin: string;
  readonly loginArgs: ReadonlyArray<string>;
  /** The variable that points the CLI at another settings folder (a provider's homePath). */
  readonly homeVariable: string | undefined;
  readonly turn: (request: AgentTurnRequest) => TurnCommand;
  readonly apiKeyEnv: (apiKey: string, baseUrl: string | undefined) => Readonly<Record<string, string>>;
  /** What a line of the CLI's own output says; undefined when the line is not one of its own. */
  readonly readLine: (line: AgentLine, turnId: string, seq: number) => LineEvents | undefined;
  /** A home for background use, seeded from the user's own; undefined when the CLI needs the real one. */
  readonly isolateHome?: (realHome: string, isolatedHome: string) => IsolatedHome;
  readonly signInStatus: (home: string, run: QuickCommand) => Effect.Effect<SignInStatus>;
}

/** An agent behind an HTTP API: it keeps no conversation of its own, so each turn sends the whole one. */
export interface HttpAgentProvider extends ProviderIdentity {
  readonly kind: "http";
}

export type AgentProvider = CliAgentProvider | HttpAgentProvider;

/** The model argument without its provider prefix, or undefined to let the CLI choose. */
export const chosenModel = (model: string, prefix: RegExp, alsoDefault?: string): string | undefined => {
  const name = model.replace(prefix, "").trim();
  return name === "" || /^(?:auto|default)$/i.test(name) || name === alsoDefault ? undefined : name;
};
