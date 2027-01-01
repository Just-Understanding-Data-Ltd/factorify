/** Shared types for ACP-speaking agent providers. Leaf module shared by index.ts and session.ts. */
import type { ProviderInfo } from "@factorify/provider-core";
import type { IsolatedHome, ProgramSignIn } from "@factorify/provider-core/node";
import type { Schema } from "effect";
import type { PermissionPolicy } from "./permissions";

/** How an agent comes by the tools of its turn. */
export type ToolAccess =
  /** It connects to their server by settings of its own, which also allow them: see `isolateHome`. */
  | { readonly by: "settings" }
  /**
   * It is told of their server when its conversation opens, and asks for leave before each call. `asked` finds the tool
   * that a request is about in its `_meta`, where the agent's program says it. The title is no proof of anything: it is
   * words for a person, and those of a command can be the command itself.
   */
  | { readonly by: "session"; readonly asked: (meta: Schema.Json | undefined) => { readonly server: string; readonly tool: string } | undefined }
  /** It calls no tool of a server, or not in the mode it has to work in: it asks for each call in what it says. */
  | { readonly by: "messages" };

export interface AcpAgent {
  readonly info: ProviderInfo;
  readonly bin: string;
  /** What starts it as an Agent Client Protocol server. */
  readonly args: ReadonlyArray<string>;
  readonly tools: ToolAccess;
  readonly signIn: ProgramSignIn;
  /** The variable that points it at another settings folder. */
  readonly homeVariable: string | undefined;
  /** The variable it takes a key in; absent when it keeps keys to itself. */
  readonly keyVariable?: string;
  /** The way to sign in that it wants named before it opens a conversation, though its sign-in is stored. */
  readonly authMethodId?: string;
  /**
   * Session settings that keep it from acting without asking. A turn does not start unless each one
   * is offered and accepted: an agent that dropped its read-only mode must not run without it.
   */
  readonly safeguards: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly permissions?: PermissionPolicy;
  /** `hasTools` when the turn's tools are to be had at TOOLS_URL with TOOLS_TOKEN, both in the program's environment. */
  readonly isolateHome?: (realHome: string, isolatedHome: string, hasTools: boolean) => IsolatedHome;
}
