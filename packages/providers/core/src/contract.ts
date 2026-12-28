/**
 * What an agent provider is. A caller runs turns and reads how they went; whether a provider starts a
 * program for each turn, talks to one over a protocol or calls an HTTP API is its own business.
 */
import { Data, type Effect, type Schema } from "effect";
import type { OptionDescriptor, ProviderLimit, ProviderModel, WantedSettings } from "./model";
import type { TurnOutput } from "./stream-line";
import type { ConversationTotal, TokensByKind } from "./usage";

/** What a provider is called. Plain data: the control plane and a browser may load it. */
export interface ProviderInfo {
  /** The id a factory's arm, a step and the stored credentials name it by. Never changes. */
  readonly id: string;
  readonly displayName: string;
  /** The value stored with its sessions. Never changes, and no two providers share one. */
  readonly protocol: string;
  readonly defaultModel: string;
  /** What to tell a person who wants to sign in, when that cannot be started from the workbench. */
  readonly signInElsewhere?: string;
  /** Set when its key may go to another address than its vendor's. Only then is a person asked for a base URL. */
  readonly takesBaseUrl?: true;
}

/** What a provider can do. A caller checks these, never the provider's id. */
export interface ProviderCapabilities {
  /** Continues a conversation by its native id. One that cannot is sent the conversation as `history`. */
  readonly resume: boolean;
  /** Continues a copy and leaves the original alone. One that cannot starts a new conversation instead. */
  readonly fork: boolean;
}

/** What the operator set for a provider. */
export interface ProviderSetup {
  /** Absent to use the agent's own sign-in. */
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  /** Another settings folder for the agent. */
  readonly homePath?: string | undefined;
  readonly binaryPath?: string | undefined;
}

/** The machine a turn runs on. */
export interface ProviderHost {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The user's own home, which agents may read their sign-in from. */
  readonly home: string;
  /** Where agents keep settings and sessions that must not mix with the user's own. */
  readonly isolatedHome: string;
}

/** One configured agent: its sign-in or key, address and home, on one machine. */
export interface ProviderInstance {
  readonly setup: ProviderSetup;
  readonly host: ProviderHost;
}

export interface ChatMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** A question with the conversation before it, for an agent that no longer has it, or never did. */
export const withConversation = (said: ReadonlyArray<ChatMessage>, question: string): string =>
  said.length === 0
    ? question
    : [
        "You are carrying on an earlier conversation. Files you made then may be gone. This is what was said:",
        ...said.map(({ role, content }) => (role === "user" ? `<question>\n${content}\n</question>` : `<your-answer>\n${content}\n</your-answer>`)),
        "Now answer this:",
        question,
      ].join("\n\n");

/** What a tool made of a call. An error is for the agent to read, and does not end its turn. */
export interface ToolAnswer {
  readonly text: string;
  readonly isError: boolean;
}

/** A tool the caller lends the agent for one turn. */
export interface TurnTool {
  /** Letters, digits and "_", so that every agent can name it. */
  readonly name: string;
  readonly description: string;
  /** The JSON Schema of an object. */
  readonly inputSchema: Schema.JsonObject;
  /** Checks what the agent gave it. Interrupted when the turn ends. */
  readonly call: (input: Schema.Json) => Effect.Effect<ToolAnswer>;
}

/** A turn, with the `reasoning` and `options` its model is to use. Absent ones leave the agent as it is. */
export interface TurnRequest extends ProviderInstance, WantedSettings {
  /** Names the turn's events. */
  readonly turnId: string;
  readonly model: string;
  readonly prompt: string;
  /** The conversation to carry on; absent to start one. `total` is what its last answer said it had come to, if it did. */
  readonly conversation?: { readonly nativeSessionId: string; readonly fork?: boolean | undefined; readonly total?: ConversationTotal | undefined } | undefined;
  /** What was said before, oldest first, for a provider that keeps no conversation itself. */
  readonly history?: ReadonlyArray<ChatMessage> | undefined;
  /** What the agent may call besides, and nothing more than without them. */
  readonly tools?: ReadonlyArray<TurnTool> | undefined;
  /**
   * The JSON Schema that the answer has to fit, which the prompt says as well. A provider whose agent can be held to one
   * does so (`schemaToHoldTo`); any other leaves it alone. Whoever asked checks the answer either way.
   */
  readonly answerSchema?: Schema.JsonObject | undefined;
  /** The folder the agent works in. It must exist. */
  readonly workspacePath: string;
  /** Told of each piece of output as it arrives, in order. */
  readonly onOutput: (output: TurnOutput) => void;
}

export interface TokenUsage {
  readonly usedTokens: number;
  readonly maxTokens?: number | undefined;
  readonly cachedTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
}

export interface TurnResult {
  /** Never empty: an agent that says nothing has failed. */
  readonly text: string;
  /** The agent's own id for the conversation, to carry it on with. */
  readonly nativeSessionId?: string | undefined;
  readonly usage?: TokenUsage | undefined;
  /** What the agent says the turn cost at list price. Owed only when a key paid for it. */
  readonly costMillicents?: number | undefined;
  /** What the turn used, from an agent that tells the kinds apart. */
  readonly tokens?: TokensByKind | undefined;
  /** The model that answered, by its full name, when the agent says it. */
  readonly model?: string | undefined;
  /** From an agent that counts the conversation and not the turn. It has to be given back when the conversation is carried on. */
  readonly conversationTotal?: ConversationTotal | undefined;
}

export type TurnFailureReason =
  | "rate_limited"
  | "signed_out"
  /** The model or its service would not do what was asked. */
  | "refused"
  /** The model does not take a setting the turn asked for, or this version of the agent takes no tools. The message says what would do. */
  | "unsupported"
  /** The program ended early, or could not be started. */
  | "crashed"
  /** The agent says its turn failed, or gave no answer. */
  | "failed"
  | "timed_out"
  | "interrupted";

export class TurnFailure extends Data.TaggedError("TurnFailure")<{
  readonly reason: TurnFailureReason;
  /** The same turn may work later, with nothing changed. */
  readonly retryable: boolean;
  readonly message: string;
  /** What the agent had said, when it said anything. */
  readonly said?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly nativeSessionId?: string | undefined;
  readonly costMillicents?: number | undefined;
}> {}

export interface SignInStatus {
  readonly oauthStatus: "authenticated" | "unauthenticated" | "unknown";
  readonly oauthAccount: string | null;
}

/** A program to run, with exactly the environment it gets. */
export interface AgentProcess {
  readonly bin: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdinText?: string;
}

/** An agent's own account, as opposed to a key the operator pays with. */
export interface ProviderSignIn {
  readonly status: (host: ProviderHost) => Effect.Effect<SignInStatus>;
  /** The program that signs in, printing a link to open; absent when it needs a person at the machine. */
  readonly login?: ((setup: ProviderSetup, host: ProviderHost) => AgentProcess) | undefined;
  /** The sites its sign-in link may be on. No other link is shown to an operator. */
  readonly hosts: ReadonlyArray<string>;
  /** What a person types to sign in at the machine. */
  readonly command: string;
}

export interface AgentProvider {
  readonly info: ProviderInfo;
  readonly capabilities: ProviderCapabilities;
  /** Absent for a provider that is only ever paid for by use. */
  readonly signIn?: ProviderSignIn | undefined;
  /** What is missing before it can run with this setup; undefined when nothing is. */
  readonly missingSetup: (setup: ProviderSetup) => string | undefined;
  /** Whether its program is on this machine. Looked up, never started. */
  readonly isPresent: (instance: ProviderInstance) => Effect.Effect<boolean>;
  /**
   * The models it offers, each with its settings, as the program or service itself says. Never a
   * turn. Empty when it cannot say. Kept for ten minutes.
   */
  readonly models: (instance: ProviderInstance) => Effect.Effect<ReadonlyArray<ProviderModel>, TurnFailure>;
  /**
   * What is left now of the limits of its subscription, as the program itself says. Never a turn, and
   * never paid for. Empty when nothing limits it, as when a key pays; it fails when the program cannot
   * say. Absent: it never can.
   */
  readonly limits?: ((instance: ProviderInstance) => Effect.Effect<ReadonlyArray<ProviderLimit>, TurnFailure>) | undefined;
  /** For a model that is not listed, or whose settings are not known. Absent: such a model takes no settings. */
  readonly fallbackOptions?: ReadonlyArray<OptionDescriptor> | undefined;
  /**
   * Run one turn. A setting its model does not take fails the turn before the prompt is sent.
   * Interrupting it is how to stop it: the interruption ends once the agent and every
   * program it started have gone.
   */
  readonly runTurn: (request: TurnRequest) => Effect.Effect<TurnResult, TurnFailure>;
}

/** The model argument without its provider prefix, or undefined to let the agent choose. */
export const chosenModel = (model: string, prefix: RegExp, alsoDefault?: string): string | undefined => {
  const name = model.replace(prefix, "").trim();
  return name === "" || /^(?:auto|default)$/i.test(name) || name === alsoDefault ? undefined : name;
};
