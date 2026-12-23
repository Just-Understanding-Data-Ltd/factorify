/** What a test has the fake Codex of testing.ts, beside this, do. Node loads this for each fake, so it takes no more of Effect than Schema. */
import * as Schema from "effect/Schema";
import type { ServerNotification } from "../generated/ServerNotification.ts";
import type { GetAccountRateLimitsResponse } from "../generated/v2/GetAccountRateLimitsResponse.ts";
import type { Model } from "../generated/v2/Model.ts";
import type { SandboxPolicy } from "../generated/v2/SandboxPolicy.ts";
import type { TurnError } from "../generated/v2/TurnError.ts";
import type { TurnStatus } from "../generated/v2/TurnStatus.ts";

/** The tokens that went into a conversation before it is opened again. Whatever Codex counts afterwards has them in it. */
export const USED_BEFORE = 9_000_000;

/** A notice about the turn; the fake adds which turn that is. */
type AboutTurn<N extends ServerNotification = ServerNotification> = N extends ServerNotification
  ? { readonly method: N["method"]; readonly params: Omit<N["params"], "threadId" | "turnId"> }
  : never;

/** What a test writes, in the types Codex makes of itself. */
export interface CodexPlan {
  readonly models: ReadonlyArray<Model>;
  readonly limits: GetAccountRateLimitsResponse;
  /** The requests it answers with an error, and what that says. */
  readonly refuses: Readonly<Record<string, string>>;
  /** The sandbox it says a conversation has. */
  readonly sandbox: SandboxPolicy;
  /** Sent while it works on the prompt. */
  readonly notices: ReadonlyArray<AboutTurn>;
  /** Sends the notices before it answers that the turn has started. */
  readonly hasty: boolean;
  /** What it asks of its client before it goes on. */
  readonly asks: ReadonlyArray<string>;
  readonly garbled: boolean;
  /** Starts a program that nobody waits for and that does not stop when asked. */
  readonly litters: boolean;
  /** How the turn ends: as Codex says, with a crash, or never. */
  readonly ends:
    | { readonly status: TurnStatus; readonly error: TurnError | null }
    | { readonly exitCode: number; readonly stderr: string }
    | "with nonsense"
    | "when interrupted"
    | "never";
}

/** The same as the fake reads it, which only passes most of it on. */
export const decodePlan = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      models: Schema.Array(Schema.JsonObject),
      limits: Schema.JsonObject,
      refuses: Schema.Record(Schema.String, Schema.String),
      sandbox: Schema.JsonObject,
      notices: Schema.Array(Schema.Struct({ method: Schema.String, params: Schema.JsonObject })),
      hasty: Schema.Boolean,
      asks: Schema.Array(Schema.String),
      garbled: Schema.Boolean,
      litters: Schema.Boolean,
      ends: Schema.Union([
        Schema.Struct({ status: Schema.String, error: Schema.NullOr(Schema.JsonObject) }),
        Schema.Struct({ exitCode: Schema.Number, stderr: Schema.String }),
        Schema.Literals(["with nonsense", "when interrupted", "never"]),
      ]),
    }),
  ),
);

export const decodeMessage = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
      method: Schema.optionalKey(Schema.String),
      params: Schema.optionalKey(Schema.Struct({ threadId: Schema.optionalKey(Schema.String), cwd: Schema.optionalKey(Schema.String) })),
    }),
  ),
);
