// @vitest-environment happy-dom
import { afterEach, expect, layer, vi } from "@effect/vitest";
import { Effect } from "effect";
import { AuthClient, AuthClientLive } from "./auth-client";

const stubFetch = (body: string) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status: 400 })),
  );

const verifyFailure = (userCode: string) =>
  Effect.gen(function* () {
    const auth = yield* AuthClient;
    return yield* Effect.flip(auth.verifyDeviceCode(userCode));
  });

layer(AuthClientLive)("AuthClientLive.verifyDeviceCode", (it) => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.effect("reports the server's error description for a rejected code", () =>
    Effect.gen(function* () {
      stubFetch(JSON.stringify({ error_description: "Device code expired." }));
      const error = yield* verifyFailure("ABCD-1234");
      expect(error.code).toBe("InvalidDeviceCode");
      expect(error.message).toBe("Device code expired.");
    }),
  );

  it.effect("falls back to a generic message when the body is not the expected JSON", () =>
    Effect.gen(function* () {
      stubFetch("<html>Bad gateway</html>");
      const error = yield* verifyFailure("ABCD-1234");
      expect(error.message).toBe("Invalid device code.");
    }),
  );
});
