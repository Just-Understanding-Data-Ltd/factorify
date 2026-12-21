import type { JsonValue, NativeMessage } from "@tx-agent-kit/runtime";
import { expect, it } from "vitest";
import { handleDispatch } from "./http";
const secret = "test-bridge-secret-at-least-32-characters";
const message = { eventId: "e", tenantId: "t", databaseId: "shard-0" };
const request = (token: string, body: JsonValue = message) =>
  new Request("http://localhost/dispatch", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
it("authenticates push delivery and only acknowledges an accepted execution", async () => {
  const seen: NativeMessage[] = [];
  const deliver = async (value: NativeMessage) => {
    seen.push(value);
  };
  expect((await handleDispatch(request("wrong"), secret, deliver)).status).toBe(
    401,
  );
  expect(
    (await handleDispatch(request(secret, { eventId: "e" }), secret, deliver))
      .status,
  ).toBe(400);
  const response = await handleDispatch(request(secret), secret, deliver);
  expect(await response.json()).toEqual({ accepted: true });
  expect(seen).toEqual([message]);
  expect(
    (
      await handleDispatch(request(secret), secret, async () => {
        throw new Error("offline");
      })
    ).status,
  ).toBe(503);
});
