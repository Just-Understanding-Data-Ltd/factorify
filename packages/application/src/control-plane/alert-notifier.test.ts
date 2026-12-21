import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { defaultFactorifyConfig } from "@tx-agent-kit/config";
import { makeResendNotifier } from "./adapters";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("emails nobody until the operator sets both alert addresses", async () => {
  let sent = 0;
  vi.stubGlobal("fetch", () => {
    sent += 1;
    return Promise.resolve(Response.json({ id: "email_1" }));
  });
  const send = (fromAddress: string, toAddress: string) =>
    Effect.runPromise(makeResendNotifier("test-key").sendAlert({ title: "t", detail: "d", fromAddress, toAddress }));

  // The defaults once held the author's own addresses, so every install would have emailed them.
  expect(await send(defaultFactorifyConfig.alerts.fromAddress, defaultFactorifyConfig.alerts.toAddress)).toEqual({ delivered: false });
  expect(await send("alerts@example.com", "")).toEqual({ delivered: false });
  expect(sent).toBe(0);
  expect(await send("alerts@example.com", "ops@example.com")).toEqual({ delivered: true, id: "email_1" });
});
