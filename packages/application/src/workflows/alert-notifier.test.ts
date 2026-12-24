import { expect, it, vi } from "@effect/vitest";
import { Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { defaultFactorifyConfig } from "@factorify/config";
import { parseJson } from "@factorify/testing/testing";
import { makeResendNotifier } from "../platform/adapters";

/** Sends an alert, and answers what was logged. */
const send = (fromAddress: string, toAddress: string, apiKey = "test-key", title = "Queue stopped") => Effect.gen(function* () {
  const log: Array<string> = [];
  yield* makeResendNotifier(apiKey)
    .sendAlert({ title, detail: "d", fromAddress, toAddress })
    .pipe(Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(({ message }) => log.push(String(message)))])));
  return log;
});

it.effect("emails nobody until the operator sets both alert addresses", () => Effect.gen(function* () {
  const sent = vi.fn(() => Promise.resolve(Response.json({ id: "email_1" })));
  vi.stubGlobal("fetch", sent);
  // The defaults once held the author's own addresses, so every install would have emailed them.
  yield* send(defaultFactorifyConfig.alerts.fromAddress, defaultFactorifyConfig.alerts.toAddress);
  yield* send("alerts@example.com", "");
  expect(sent).not.toHaveBeenCalled();
  expect(yield* send("alerts@example.com", "ops@example.com")).toEqual([]);
  expect(sent).toHaveBeenCalledTimes(1);
}));

it.effect("says in the log that an email was refused or could not be sent, and never logs the key", () => Effect.gen(function* () {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("no", { status: 403 })));
  expect(yield* send("alerts@example.com", "ops@example.com")).toEqual(['Alert "Queue stopped" could not be emailed: HTTP 403']);
  vi.unstubAllGlobals();
  // A header with a line break is refused before anything is sent, with a message that holds the header.
  expect(yield* send("alerts@example.com", "ops@example.com", "secret\nkey")).toEqual(['Alert "Queue stopped" could not be emailed: TypeError']);
}));

it.effect("puts a title of several lines on one in the subject, and leaves it as it is in the text", () => Effect.gen(function* () {
  const sent: Array<string> = [];
  vi.stubGlobal("fetch", async (_url: string, { body }: RequestInit) => {
    sent.push(String(body));
    return Response.json({ id: "email_1" });
  });
  yield* send("alerts@example.com", "ops@example.com", "test-key", "Rivers\r\n  of   Europe\tstopped\n");
  expect(sent.map((body) => parseJson(body))).toMatchObject([{ subject: "[Factorify Alert] Rivers of Europe stopped", text: "Rivers\r\n  of   Europe\tstopped\n\n\nd\n" }]);
}));

// The alert is told once: an email that is given up is one that nobody ever gets.
it.live("sends an email again when Resend has no room or is away for a moment, as the same email", () => Effect.gen(function* () {
  const answers = [() => Promise.resolve(new Response("slow down", { status: 429 })), () => Promise.reject(new TypeError("fetch failed", { cause: new Error("read ECONNRESET") }))];
  const keys: Array<string | null> = [];
  vi.stubGlobal("fetch", (_url: string, { headers }: RequestInit) => {
    keys.push(new Headers(headers).get("idempotency-key"));
    return answers.shift()?.() ?? Promise.resolve(Response.json({ id: "email_1" }));
  });
  expect(yield* send("alerts@example.com", "ops@example.com")).toEqual([]);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
  expect(keys[0]).toBeTruthy();
}));

it.effect("gives up on a service that never answers before a worker gives up on the control plane that waits for it", () => Effect.gen(function* () {
  vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))));
  const log: Array<string> = [];
  const sending = makeResendNotifier("test-key").sendAlert({ title: "Queue stopped", detail: "d", fromAddress: "alerts@example.com", toAddress: "ops@example.com" });
  yield* Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(sending);
    yield* TestClock.adjust("14 seconds");
    yield* Fiber.join(fiber);
  }).pipe(Effect.provide([TestClock.layer(), Logger.layer([Logger.make(({ message }) => log.push(String(message)))])]));
  expect(log).toEqual(['Alert "Queue stopped" could not be emailed: no answer']);
}));
