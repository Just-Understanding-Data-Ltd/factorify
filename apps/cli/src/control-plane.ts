/** The control plane, as the CLI talks to it. */
import * as Undici from "@effect/platform-node/Undici";
import {
  type ControlPlaneAnswer,
  type ControlPlaneCallOptions,
  type ControlPlaneClientError,
  controlPlaneContracts,
  type ControlPlaneFetch,
  type ControlPlaneReply,
  makeControlPlaneClient,
  type UseCaseContract,
} from "@factorify/application/control-plane/catalog";
import { sentence } from "@factorify/application/control-plane/schemas";
import { CONTROL_PLANE_DEFAULTS } from "@factorify/config";
import { Effect, Option, Schema } from "effect";
import { type CommandFailure, refuse } from "./commands/command";

/** Where the control plane is that the CLI and a worker with these settings talk to. */
export const planeAddress = (env: Readonly<Record<string, string | undefined>>): string =>
  env["FACTORIFY_URL"] || env["FACTORIFY_CONTROL_PLANE_URL"] || `http://127.0.0.1:${CONTROL_PLANE_DEFAULTS.port}`;

/** How long a call may take. */
const CALL_TIMEOUT_MS = 30_000;
/** The same for a backup: copying a large database, checking it and sending it to R2 runs inside the request. */
const BACKUP_TIMEOUT_MS = 15 * 60_000;

/** By itself Node gives up on an answer that has not begun after five minutes, whatever the call's own limit is. */
const patient = { dispatcher: new Undici.Dispatcher1Wrapper(new Undici.Agent({ headersTimeout: 0 })) };
const patientFetch: ControlPlaneFetch = (url, init) => {
  const options = { ...init, ...patient };
  return fetch(url, options);
};

const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.optionalKey(Schema.String), path: Schema.optionalKey(Schema.String) }));

/** Nothing is there. With the code `transport`, as it may be back in a moment. */
const silent = (baseUrl: string, why: string): CommandFailure =>
  refuse(`No control plane answers at ${baseUrl} (${why}). Start it, or say where it is with FACTORIFY_URL.`, "transport");

export const tooOld = (baseUrl: string): CommandFailure => refuse(`The control plane at ${baseUrl} is older than this command. Update it: pnpm factorify update`);

const inWords = (baseUrl: string, { reason, status, message, body }: ControlPlaneClientError): CommandFailure => {
  const notOurs = `What answers at ${baseUrl} is not a control plane of this version. Is the address right, and is it up to date?`;
  if (reason === "transport") return silent(baseUrl, message);
  if (reason === "decode") return refuse(notOurs);
  if (reason === "input") return refuse(message);
  const { code, path } = Option.getOrElse(decodeRefusal(body), () => ({ code: undefined, path: undefined }));
  if (status === 401) return refuse(`${sentence(message)} Set FACTORIFY_OPERATOR_TOKEN to the token that the control plane was started with.`, code);
  if (code !== undefined) return refuse(sentence(message), code);
  // A proxy says so when the control plane behind it is away.
  if (status >= 500) return silent(baseUrl, `HTTP ${status}`);
  // It names the path that it does not know.
  return status === 404 && path !== undefined ? tooOld(baseUrl) : refuse(notOurs);
};

export const makeControlPlane = (options: {
  readonly baseUrl: string;
  readonly workerToken: string;
  readonly operatorToken: string;
  readonly fetch?: ControlPlaneFetch | undefined;
}) => {
  const { workerToken, operatorToken } = options;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchFn: ControlPlaneFetch = options.fetch ?? patientFetch;
  const client = makeControlPlaneClient({ baseUrl, fetch: fetchFn });
  const bearer = (token: string): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});
  /** The token a use case asks for; an operator's call without an operator token sends the worker's, if any. */
  const authFor = (auth: UseCaseContract["auth"]) => bearer(auth === "worker-bearer" ? workerToken : operatorToken || workerToken);

  /** Its token, and its timeout, which starts at once. */
  const optionsOf = ({ id, auth }: UseCaseContract): ControlPlaneCallOptions => ({
    headers: authFor(auth),
    signal: AbortSignal.timeout(id === controlPlaneContracts.admin.backupDatabase.id ? BACKUP_TIMEOUT_MS : CALL_TIMEOUT_MS),
  });

  const call = <C extends UseCaseContract>(
    entry: C,
    input: C["input"]["Encoded"],
    headers: Readonly<Record<string, string>> = {},
  ): Effect.Effect<ControlPlaneReply, ControlPlaneClientError> =>
    Effect.suspend(() => {
      const options = optionsOf(entry);
      return client.call(entry, input, { ...options, headers: { ...options.headers, ...headers } });
    });

  return {
    baseUrl,
    call,
    /** A call whose answer is shown to a person: as text and as its contract declares it, or why there is none in words. */
    ask: <C extends UseCaseContract, A extends object>(entry: C & { readonly output: Schema.Codec<A, object> }, input: C["input"]["Encoded"]): Effect.Effect<ControlPlaneAnswer<A>, CommandFailure> =>
      Effect.suspend(() => client.ask<C, A>(entry, input, optionsOf(entry))).pipe(Effect.mapError((error) => inWords(baseUrl, error))),
    /** The same for a contract that does not declare its answer yet: `answer` says what it is. */
    askAs: <C extends UseCaseContract, A, I>(
      entry: C,
      input: C["input"]["Encoded"],
      answer: Schema.Codec<A, I>,
    ): Effect.Effect<ControlPlaneAnswer<A>, CommandFailure> =>
      call(entry, input).pipe(
        Effect.mapError((error) => inWords(baseUrl, error)),
        Effect.flatMap(({ text, body }) =>
          Schema.decodeUnknownEffect(answer)(body).pipe(
            Effect.map((value) => ({ text, value })),
            Effect.mapError(() => refuse(`What answers at ${baseUrl} is not a control plane of this version. Is the address right, and is it up to date?`)),
          ),
        ),
      ),
    /** Why nothing came of a call that this did not make. */
    silent: (why: string) => silent(baseUrl, why),
    /** The live events, as the control plane writes them. Whoever takes them has to read or cancel them. */
    liveEvents: Effect.tryPromise({
      try: (signal) => fetchFn(`${baseUrl}/v1/events`, { headers: authFor("tailscale-operator"), signal }),
      catch: (cause) => silent(baseUrl, cause instanceof Error ? cause.message : String(cause)),
    }).pipe(
      Effect.timeoutOrElse({ duration: CALL_TIMEOUT_MS, orElse: () => Effect.fail(silent(baseUrl, "it took too long")) }),
      Effect.flatMap(({ ok, status, body }) =>
        ok && body
          ? Effect.succeed(body)
          : Effect.promise(async () => body?.cancel()).pipe(
              Effect.andThen(Effect.fail(status >= 500 ? silent(baseUrl, `HTTP ${status}`) : refuse(`${baseUrl} does not let its events be followed (HTTP ${status}).`))),
            ),
      ),
    ),
  };
};

export type ControlPlane = ReturnType<typeof makeControlPlane>;
