import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { callProvider, type SendRequest } from "./http";

const secret = { header: "x-key", value: Redacted.make("k-123") };
const call = (send: SendRequest) => callProvider({ provider: "acme", url: "https://acme.test/v1", json: { a: 1 }, secret, spends: true, send });
const failure = (send: SendRequest) => Effect.flip(call(send));

describe("calling a provider", () => {
  it.effect("sends JSON with the key, and follows no redirect that would take the key along", () => Effect.gen(function* () {
    const sent: Array<RequestInit> = [];
    const answer = yield* call((_, init) => (sent.push(init), Promise.resolve(new Response("ok", { headers: { "x-id": "7" } }))));
    expect(new TextDecoder().decode(answer.bytes)).toBe("ok");
    expect(answer.headers.get("x-id")).toBe("7");
    expect(sent[0]).toMatchObject({ method: "POST", body: '{"a":1}', redirect: "manual", headers: { "x-key": "k-123", "content-type": "application/json" } });
  }));

  it.effect("tells a call that was never sent from one whose answer was lost", () => Effect.gen(function* () {
    for (const code of ["ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "ENETUNREACH", "EHOSTUNREACH", "CERT_HAS_EXPIRED", "SELF_SIGNED_CERT_IN_CHAIN"]) {
      expect(yield* failure(() => Promise.reject(new TypeError("fetch failed", { cause: { code } }))), code).toMatchObject({ retryable: true, charged: "no" });
    }
    const reset = new TypeError("fetch failed", { cause: new Error("read ECONNRESET with k-123") });
    expect(yield* failure(() => Promise.reject(reset))).toMatchObject({ retryable: true, charged: "maybe", message: "acme gave no answer: fetch failed: read ECONNRESET with [key]" });
  }));

  it.effect.each([
    [302, { signature: "acme_http_302", retryable: false, charged: "no" }],
    [400, { signature: "acme_http_400", retryable: false, charged: "no" }],
    [429, { signature: "provider_rate_limit_acme", retryable: true, charged: "no" }],
    [500, { signature: "acme_http_500", retryable: true, charged: "no" }],
    [504, { signature: "acme_http_504", retryable: true, charged: "maybe" }],
    [524, { signature: "acme_http_524", retryable: true, charged: "maybe" }],
  ] as const)("reads status %i", ([status, expected]) => Effect.gen(function* () {
    const error = yield* failure(() => Promise.resolve(new Response("you sent k-123", { status })));
    expect(error).toMatchObject(expected);
    expect(error.message).toBe(`acme answered ${status}: you sent [key]`);
  }));
});
