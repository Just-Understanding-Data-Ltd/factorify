import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempFolder } from "@tx-agent-kit/testing/testing";
import { createSecretsCipher } from "./secrets-crypto";

// A key in the environment would be used instead of the keyfile.
beforeEach(() => void vi.stubEnv("FACTORIFY_SECRETS_KEY", ""));
afterEach(() => void vi.unstubAllEnvs());

describe("secrets keyfile", () => {
  // A new key in its place would make every saved provider key undecryptable.
  it("refuses a malformed keyfile and never overwrites it", async () => {
    const keyPath = join(tempFolder(), "secrets.key");
    writeFileSync(keyPath, "not-a-key\n");
    const result = await Effect.runPromise(Effect.result(createSecretsCipher(keyPath)));
    expect(result._tag).toBe("Failure");
    expect(readFileSync(keyPath, "utf8")).toBe("not-a-key\n");
  });

  it("creates a key once and decrypts with it after a restart", async () => {
    const keyPath = join(tempFolder(), "secrets.key");
    const first = await Effect.runPromise(createSecretsCipher(keyPath));
    const sealed = first.encrypt("sk-test-123456789");
    const second = await Effect.runPromise(createSecretsCipher(keyPath));
    expect(second.decrypt(sealed)).toBe("sk-test-123456789");
  });

  // A key that lives only in memory could not read the saved keys after a restart.
  it("fails when the keyfile cannot be created", async () => {
    const blocker = join(tempFolder(), "file-not-dir");
    writeFileSync(blocker, "");
    const result = await Effect.runPromise(Effect.result(createSecretsCipher(join(blocker, "secrets.key"))));
    expect(result._tag).toBe("Failure");
  });
});
