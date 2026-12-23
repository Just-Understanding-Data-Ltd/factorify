/** The T3 Code server of this machine: where it is, and how it is called. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { abortable, type ProviderInstance, reasonOf, requestError, textOf, type TurnFailure, turnFailure } from "@factorify/provider-core";
import { folderAt } from "@factorify/provider-core/node";
import { Data, Effect, Option, Schema } from "effect";

/** What went wrong between Factorify and T3 Code. */
export class T3Error extends Data.TaggedError("T3Error")<{
  /** `denied`: it does not accept the token. `refused`: it understood, and would not. */
  readonly kind: "unreachable" | "denied" | "refused";
  readonly message: string;
}> {}

export const asTurnFailure = ({ kind, message }: T3Error): TurnFailure => {
  if (kind === "unreachable") return turnFailure("failed", message, { retryable: true });
  return turnFailure(kind === "denied" ? "signed_out" : (reasonOf(message) ?? "failed"), message);
};

export interface T3Server {
  /** Its address, always on this machine. */
  readonly origin: string;
  /** T3 Code's own folder. */
  readonly home: string;
  readonly program: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where Factorify keeps what it knows of this server: its token and the projects it made. */
  readonly records: string;
}

export const programOf = ({ setup }: ProviderInstance): string => setup.binaryPath || "t3";

const homeOf = ({ setup, host }: ProviderInstance): string =>
  setup.homePath ? folderAt(setup.homePath, host.home) : host.env["T3CODE_HOME"] || join(host.home, ".t3");

/** T3 Code writes this file when it starts and removes it when it stops. */
const stateFile = (instance: ProviderInstance): string => join(homeOf(instance), "userdata", "server-runtime.json");

export const recordsOf = (instance: ProviderInstance): string =>
  join(instance.host.isolatedHome, "t3", createHash("sha256").update(homeOf(instance)).digest("hex").slice(0, 16));

export const isRunning = (instance: ProviderInstance): boolean => existsSync(stateFile(instance));

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ origin: Schema.String })));

export const findServer = (instance: ProviderInstance): Effect.Effect<T3Server, T3Error> =>
  Effect.gen(function* () {
    const home = homeOf(instance);
    const read = yield* Effect.option(Effect.try({ try: () => readFileSync(stateFile(instance), "utf8"), catch: () => "missing" as const }));
    const state = Option.flatMap(read, decodeState);
    if (Option.isNone(state) || !URL.canParse(state.value.origin)) {
      return yield* new T3Error({ kind: "unreachable", message: `T3 Code is not running on this machine: nothing in ${home} says where it listens. Start it, then try again` });
    }
    return { origin: new URL(state.value.origin).origin, home, program: programOf(instance), env: { HOME: instance.host.home, ...instance.host.env }, records: recordsOf(instance) };
  });

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

/** One request, which ends by its time limit even where it cannot be interrupted. */
export const send = (
  { origin }: T3Server,
  path: string,
  { timeoutMs, ...request }: { readonly method: "POST" | "DELETE"; readonly headers: Readonly<Record<string, string>>; readonly body?: string; readonly timeoutMs: number },
): Effect.Effect<Reply, T3Error> =>
  abortable((signal) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        // A redirect could carry the prompt and the token to another host.
        try: () => fetch(`${origin}${path}`, { ...request, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), redirect: "error" }),
        catch: requestError,
      });
      return { status: response.status, headers: response.headers, text: yield* textOf(response) };
    }),
  ).pipe(Effect.mapError(({ message }) => new T3Error({ kind: "unreachable", message: `T3 Code did not answer at ${origin}. ${message}` })));
