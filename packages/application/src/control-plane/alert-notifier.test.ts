import { Effect, Logger } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import { makeResendNotifier } from "./adapters";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Sends an alert, and answers what was logged. */
const send = async (fromAddress: string, toAddress: string, apiKey = "test-key") => {
  const log: Array<string> = [];
  await Effect.runPromise(
    makeResendNotifier(apiKey)
      .sendAlert({ title: "Queue stopped", detail: "d", fromAddress, toAddress })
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
