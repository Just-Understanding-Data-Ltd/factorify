import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { contract } from "./contract";
import { useCase } from "./use-case";
import { openUseCaseTestDeps } from "./testing";

const Signal = Schema.Struct({ id: Schema.String, status: Schema.String, score: Schema.optionalKey(Schema.Finite) });
const listSignals = contract({
  id: "signals.example",
  summary: "An example.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/example" },
  input: Schema.Struct({}),
  output: Schema.Struct({ signals: Schema.Array(Signal) }),
});

const answered = (signals: ReadonlyArray<typeof Signal.Type>) =>
  Effect.gen(function* () {
    const { deps } = yield* openUseCaseTestDeps();
    return yield* useCase({ ...listSignals, deps: [], run: () => Effect.succeed({ signals }) }).execute(deps, {});
  });

it.effect("sends the fields that the contract declares, and no other that a row happens to have", () => Effect.gen(function* () {
  const row = { id: "sig_1", status: "a status nobody lists", deferred_token: "secret" };
  expect(yield* answered([row])).toEqual({ output: { signals: [{ id: "sig_1", status: row.status }] }, httpStatus: 200 });
}));

it.effect("refuses to send an answer that is not as declared, and names the operation and the field, not the value", () => Effect.gen(function* () {
  // JSON has no such number: a client would get null.
  const { code, message } = yield* Effect.flip(answered([{ id: "sig_1", status: "waiting", score: Number.NaN }]));
  expect({ code, message }).toEqual({ code: "external_error", message: 'signals.example: the answer is not as declared: Expected a finite number\n  at ["signals"][0]["score"]' });
}));
