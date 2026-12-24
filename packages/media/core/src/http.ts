/** Calling a provider over HTTP: with a deadline, and with the key kept out of every message. */
import { Effect, Redacted, Schema } from "effect";
import { MediaProviderError, rateLimitSignature } from "./provider";

export type SendRequest = (url: string, init: RequestInit) => Promise<Response>;

export interface ProviderCall {
  /** The provider's id. */
  readonly provider: string;
  readonly url: string;
  /** A body makes it a POST. */
  readonly json?: Schema.Json;
  readonly headers?: Readonly<Record<string, string>>;
  /** The header that carries the key. */
  readonly secret?: { readonly header: string; readonly value: Redacted.Redacted };
  /** The provider charges for this call. When its answer is lost, the money may be gone. */
  readonly spends?: boolean;
  /** Five minutes by default. */
  readonly timeoutMs?: number;
  /** `fetch`, unless a test answers instead. */
  readonly send?: SendRequest | undefined;
}

export interface ProviderAnswer {
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

const MAX_TOLD_CHARS = 500;
/** The request never left this machine: there was no connection, or not to whom it was meant for. */
const NEVER_SENT = [
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER",
] as const;
const neverSent = Schema.is(Schema.Struct({ cause: Schema.Struct({ code: Schema.Literals(NEVER_SENT) }) }));
/** fetch itself says only that it failed. Its cause says why, such as that there is no such address. */
const reasonsOf = <E>(error: E): string =>
  error instanceof Error ? [error, error.cause].flatMap((each) => (each instanceof Error && each.message !== "" ? [each.message.trim()] : [])).join(": ") : String(error);
/** A gateway that lost the answer, or gave up waiting for it, says nothing about the work behind it. */
const ANSWER_LOST: ReadonlySet<number> = new Set([502, 504, 520, 522, 524]);

/** Whether the same call may succeed later. */
export const isPassingStatus = (status: number): boolean => status === 408 || status === 425 || status === 429 || status >= 500;

export const callProvider = (call: ProviderCall): Effect.Effect<ProviderAnswer, MediaProviderError> => {
  const { provider, url, json, headers = {}, secret, spends = false, timeoutMs = 300_000, send = fetch } = call;
  const key = secret && Redacted.value(secret.value);
  const withoutKey = (text: string) => (key ? text.replaceAll(key, "[key]") : text).slice(0, MAX_TOLD_CHARS);
  const maybeCharged = spends ? "maybe" : "no";
  return Effect.tryPromise({
    try: (interrupted) =>
      send(url, {
        method: json === undefined ? "GET" : "POST",
        headers: {
          ...(json === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
          ...(secret && key !== undefined ? { [secret.header]: key } : {}),
        },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
        // A redirect would take the key along to wherever it points. Not followed, it is an answer that did nothing.
        redirect: secret ? "manual" : "follow",
        signal: AbortSignal.any([interrupted, AbortSignal.timeout(timeoutMs)]),
      }).then((response) => response.arrayBuffer().then((body) => ({ response, bytes: new Uint8Array(body) }))),
    catch: (error) =>
      new MediaProviderError({
        signature: `${provider}_unreachable`,
        message: withoutKey(`${provider} gave no answer: ${reasonsOf(error)}`),
        retryable: true,
        charged: neverSent(error) ? "no" : maybeCharged,
      }),
  }).pipe(
    Effect.flatMap(({ response: { ok, status, headers: answered }, bytes }) =>
      ok
        ? Effect.succeed({ headers: answered, bytes })
        : new MediaProviderError({
            signature: status === 429 ? rateLimitSignature(provider) : `${provider}_http_${status}`,
            message: withoutKey(`${provider} answered ${status}: ${new TextDecoder().decode(bytes)}`),
            retryable: isPassingStatus(status),
            charged: ANSWER_LOST.has(status) ? maybeCharged : "no",
          }),
    ),
  );
};
