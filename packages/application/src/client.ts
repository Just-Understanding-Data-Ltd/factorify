/**
 * A typed HTTP client for any catalog entry. It sends an input the way the control plane's HTTP
 * adapter (`apps/control-plane/src/use-case-http.ts`) reads it back: path parameters in the path,
 * the other fields in the query string for GET and DELETE (and beside a raw body) or in a JSON
 * body otherwise. Before sending it checks that input, as the server will see it, against the use
 * case's schema, so a mistake is reported without a round trip.
 */
import { Data, Effect, Option, Schema } from "effect";
import { type AnswerOf, pathParameters, type UseCaseContract } from "./platform/contract";

/** The fetch the client needs: a URL string and request options. */
export type ControlPlaneFetch = (url: string, init: RequestInit) => Promise<Response>;

export class ControlPlaneClientError extends Data.TaggedError("ControlPlaneClientError")<{
  /**
   * - `input`: refused before sending, because the server would refuse it too.
   * - `transport`: nothing answered (refused connection, timeout).
   * - `status`: the control plane answered with a failure status.
   * - `decode`: it answered with success but the body is not JSON, or not the answer that `ask` expects.
   */
  readonly reason: "input" | "transport" | "status" | "decode";
  readonly useCaseId: string;
  /** The HTTP status, or 0 when nothing answered. */
  readonly status: number;
  /** The response body exactly as sent, or "" when there was none. */
  readonly text: string;
  /** The response body as JSON, when it was JSON: for a failure status, the server's `{ error, code }`. */
  readonly body: Schema.Json | undefined;
  readonly message: string;
}> {}

/** A successful answer: its status, the body as sent and the body as JSON. */
export interface ControlPlaneReply {
  readonly status: number;
  readonly text: string;
  readonly body: Schema.Json;
}

/** The answer an operation declares, and the body as sent. */
export interface ControlPlaneAnswer<A> {
  readonly text: string;
  readonly value: A;
}

export interface ControlPlaneClientOptions {
  /** The control plane's origin, e.g. `http://127.0.0.1:4310`. */
  readonly baseUrl: string;
  readonly fetch?: ControlPlaneFetch;
  /** Sent with every call, e.g. the worker `Authorization` header. */
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ControlPlaneCallOptions {
  /** Sent with this call only, after every other header, e.g. a raw body's `Content-Type`. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

interface PreparedRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string | undefined;
}

const decodeJsonObject = Schema.decodeEffect(Schema.fromJsonString(Schema.JsonObject));
const decodeJsonText = Schema.decodeOption(Schema.fromJsonString(Schema.Json));
const decodeErrorMessage = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

/** A path parameter or query value as the text the server receives; undefined for anything else. */
const scalarText = (value: Schema.Json): string | undefined =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;

/** A value as one part of a URL's path. None for a value that every URL leaves out: the request would reach another operation. */
export const pathSegment = (value: string): string | undefined => (/^\.{0,2}$/.test(value) ? undefined : encodeURIComponent(value));

/** Fill the request from the input, and check the input exactly as the server will decode it. */
const prepare = (
  baseUrl: string,
  entry: UseCaseContract,
  input: Schema.JsonObject,
  defaultHeaders: Readonly<Record<string, string>>,
): Effect.Effect<PreparedRequest, ControlPlaneClientError> =>
  Effect.gen(function* () {
    const refuse = (message: string) =>
      new ControlPlaneClientError({ reason: "input", useCaseId: entry.id, status: 0, text: "", body: undefined, message });
    const { method, alsoAt, rawBodyField, headersField } = entry.http;
    const fields = new Map(Object.entries(input));
    const path = alsoAt !== undefined && pathParameters(alsoAt).every((name) => fields.has(name)) ? alsoAt : entry.http.path;

    const pathParams: Record<string, string> = {};
    const segments: Array<string> = [];
    for (const segment of path.split("/")) {
      if (!segment.startsWith(":")) {
        segments.push(segment);
        continue;
      }
      const name = segment.slice(1);
      const value = fields.get(name);
      const text = value === undefined ? undefined : scalarText(value);
      const part = text === undefined ? undefined : pathSegment(text);
      if (text === undefined || part === undefined) return yield* refuse(`${entry.id}: path parameter ${name} needs a value, and not "." or ".."`);
      pathParams[name] = text;
      segments.push(part);
      fields.delete(name);
    }

    let rawBody: string | undefined;
    if (rawBodyField !== undefined) {
      const value = fields.get(rawBodyField) ?? "";
      if (typeof value !== "string") return yield* refuse(`${entry.id}: ${rawBodyField} must be text`);
      rawBody = value;
      fields.delete(rawBodyField);
    }

    const sentHeaders: Record<string, string> = {};
    if (headersField !== undefined) {
      const value = fields.get(headersField);
      if (value !== undefined) {
        const decoded = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String))(value);
        if (Option.isNone(decoded)) return yield* refuse(`${entry.id}: ${headersField} must map header names to text`);
        for (const [name, text] of Object.entries(decoded.value)) sentHeaders[name.toLowerCase()] = text;
      }
      fields.delete(headersField);
    }

    // Without a JSON body every other field travels in the query string, which carries only text.
    const inQuery = rawBodyField !== undefined || method === "GET" || method === "DELETE";
    const query = new URLSearchParams();
    const queryFields: Record<string, string> = {};
    if (inQuery) {
      for (const [name, value] of fields) {
        if (value === null) continue;
        const text = scalarText(value);
        if (text === undefined) return yield* refuse(`${entry.id}: ${name} cannot be sent in the query string`);
        query.set(name, text);
        queryFields[name] = text;
      }
    }
    const jsonBody: Schema.JsonObject = inQuery ? {} : Object.fromEntries(fields);

    // The input as the server's HTTP adapter assembles it: query, body, raw body, headers, path.
    const serverInput = {
      ...queryFields,
      ...jsonBody,
      ...(rawBodyField === undefined ? {} : { [rawBodyField]: rawBody ?? "" }),
      ...(headersField === undefined ? {} : { [headersField]: sentHeaders }),
      ...pathParams,
    };
    yield* Schema.decodeUnknownEffect(entry.input)(serverInput).pipe(
      Effect.mapError((error) => refuse(`${entry.id}: ${error.message}`)),
    );

    const headers = new Headers(defaultHeaders);
    if (rawBodyField !== undefined) headers.set("Content-Type", "text/plain; charset=utf-8");
    else if (!inQuery) headers.set("Content-Type", "application/json");
    for (const [name, text] of Object.entries(sentHeaders)) headers.set(name, text);
    const search = query.toString();
    return {
      url: `${baseUrl}${segments.join("/")}${search ? `?${search}` : ""}`,
      headers,
      body: rawBodyField !== undefined ? rawBody : inQuery ? undefined : JSON.stringify(jsonBody),
    };
  });

/**
 * A client for the control plane at `baseUrl`. `call` resolves with the JSON a use case answered
 * with, or fails with a `ControlPlaneClientError` that keeps the status and the server's body.
 * `ask` also reads that JSON as the answer the contract declares, without the fields it does not know.
 */
export const makeControlPlaneClient = (options: ControlPlaneClientOptions) => {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchFn = options.fetch ?? fetch;
  const call = <C extends UseCaseContract>(
    entry: C,
    input: C["input"]["Encoded"],
    callOptions: ControlPlaneCallOptions = {},
  ): Effect.Effect<ControlPlaneReply, ControlPlaneClientError> =>
    Effect.gen(function* () {
      const fail = (reason: ControlPlaneClientError["reason"], status: number, text: string, message: string) =>
        new ControlPlaneClientError({
          reason,
          useCaseId: entry.id,
          status,
          text,
          body: Option.getOrUndefined(decodeJsonText(text)),
          message,
        });
      // As text first: JSON leaves out a field without a value, wherever it is.
      const fields = yield* decodeJsonObject(JSON.stringify(input)).pipe(
        Effect.mapError(() => fail("input", 0, "", `${entry.id}: input must be a JSON object`)),
      );
      const request = yield* prepare(baseUrl, entry, fields, options.headers ?? {});
      for (const [name, text] of Object.entries(callOptions.headers ?? {})) request.headers.set(name, text);
      const transportFailure = <E>(error: E) =>
        fail("transport", 0, "", error instanceof Error ? error.message : String(error));
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetchFn(request.url, {
            method: entry.http.method,
            headers: request.headers,
            ...(request.body === undefined ? {} : { body: request.body }),
            signal: callOptions.signal ? AbortSignal.any([signal, callOptions.signal]) : signal,
          }),
        catch: transportFailure,
      });
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: transportFailure,
      });
      const { status, ok } = response;
      if (!ok) {
        const message = Option.match(Option.flatMap(decodeJsonText(text), decodeErrorMessage), {
          onNone: () => `${entry.id}: HTTP ${status}`,
          onSome: ({ error }) => error,
        });
        return yield* fail("status", status, text, message);
      }
      const body = decodeJsonText(text);
      if (Option.isNone(body)) return yield* fail("decode", status, text, `${entry.id}: the answer is not JSON`);
      return { status, text, body: body.value };
    });
  const ask = <C extends UseCaseContract>(
    entry: C,
    input: C["input"]["Encoded"],
    callOptions?: ControlPlaneCallOptions,
  ): Effect.Effect<ControlPlaneAnswer<AnswerOf<C>>, ControlPlaneClientError> =>
    Effect.flatMap(call(entry, input, callOptions), ({ text, body, status }) =>
      Schema.decodeUnknownEffect(entry.output)(body).pipe(
        Effect.map((value) => ({ text, value })),
        Effect.mapError(
          (error) => new ControlPlaneClientError({ reason: "decode", useCaseId: entry.id, status, text, body, message: `${entry.id}: the answer is not as declared: ${error.message}` }),
        ),
      ),
    );
  return { call, ask };
};

export type ControlPlaneClient = ReturnType<typeof makeControlPlaneClient>;
