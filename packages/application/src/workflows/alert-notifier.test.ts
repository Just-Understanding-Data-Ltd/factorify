import { Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { expect, it, vi } from "vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import { parseJson } from "@factorify/testing/testing";
import { makeResendNotifier } from "../platform/adapters";

/** Sends an alert, and answers what was logged. */
const send = async (fromAddress: string, toAddress: string, apiKey = "test-key", title = "Queue stopped") => {
  const log: Array<string> = [];
  await Effect.runPromise(
    makeResendNotifier(apiKey)
      .sendAlert({ title, detail: "d", fromAddress, toAddress })
      .pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => log.push(String(message)))]))),
  );
  return log;
};

it("emails nobody until the operator sets both alert addresses", async () => {
  const sent = vi.fn(() => Promise.resolve(Response.json({ id: "email_1" })));
  vi.stubGlobal("fetch", sent);
  // The defaults once held the author's own addresses, so every install would have emailed them.
  await send(defaultFactorifyConfig.alerts.fromAddress, defaultFactorifyConfig.alerts.toAddress);
  await send("alerts@example.com", "");
  expect(sent).not.toHaveBeenCalled();
  expect(await send("alerts@example.com", "ops@example.com")).toEqual([]);
  expect(sent).toHaveBeenCalledTimes(1);
});

it("says in the log that an email was refused or could not be sent, and never logs the key", async () => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("no", { status: 403 })));
  expect(await send("alerts@example.com", "ops@example.com")).toEqual(['Alert "Queue stopped" could not be emailed: HTTP 403']);
  vi.unstubAllGlobals();
  // A header with a line break is refused before anything is sent, with a message that holds the header.
  expect(await send("alerts@example.com", "ops@example.com", "secret\nkey")).toEqual(['Alert "Queue stopped" could not be emailed: TypeError']);
});

it("puts a title of several lines on one in the subject, and leaves it as it is in the text", async () => {
  const sent: Array<string> = [];
  vi.stubGlobal("fetch", async (_url: string, { body }: RequestInit) => {
    sent.push(String(body));
    return Response.json({ id: "email_1" });
  });
  await send("alerts@example.com", "ops@example.com", "test-key", "Rivers\r\n  of   Europe\tstopped\n");
  expect(sent.map((body) => parseJson(body))).toMatchObject([{ subject: "[Factorify Alert] Rivers of Europe stopped", text: "Rivers\r\n  of   Europe\tstopped\n\n\nd\n" }]);
});

// The alert is told once: an email that is given up is one that nobody ever gets.
it("sends an email again when Resend has no room or is away for a moment, as the same email", async () => {
  const answers = [() => Promise.resolve(new Response("slow down", { status: 429 })), () => Promise.reject(new TypeError("fetch failed", { cause: new Error("read ECONNRESET") }))];
  const keys: Array<string | null> = [];
  vi.stubGlobal("fetch", (_url: string, { headers }: RequestInit) => {
    keys.push(new Headers(headers).get("idempotency-key"));
    return answers.shift()?.() ?? Promise.resolve(Response.json({ id: "email_1" }));
  });
  expect(await send("alerts@example.com", "ops@example.com")).toEqual([]);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
  expect(keys[0]).toBeTruthy();
});

it("gives up on a service that never answers before a worker gives up on the control plane that waits for it", async () => {
  vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))));
  const log: Array<string> = [];
  const sending = makeResendNotifier("test-key").sendAlert({ title: "Queue stopped", detail: "d", fromAddress: "alerts@example.com", toAddress: "ops@example.com" });
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(sending);
      yield* TestClock.adjust("14 seconds");
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide([TestClock.layer(), Logger.layer([Logger.make(({ message }) => log.push(String(message)))])])),
  );
  expect(log).toEqual(['Alert "Queue stopped" could not be emailed: no answer']);
});
