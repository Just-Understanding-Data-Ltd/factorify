import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecretsCipher } from "./secrets-crypto";

const dirs: Array<string> = [];
// A key in the environment would be used instead of the keyfile.
beforeEach(() => void vi.stubEnv("FACTORIFY_SECRETS_KEY", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-secrets-"));
  dirs.push(dir);
  return dir;
};

describe("secrets keyfile", () => {
  // A keyfile that did not parse was silently replaced with a new random key, so every saved
  // provider key became permanently undecryptable.
  it("refuses a malformed keyfile and never overwrites it", async () => {
    const keyPath = join(tempDir(), "secrets.key");
    writeFileSync(keyPath, "not-a-key\n");
    const result = await Effect.runPromise(Effect.result(createSecretsCipher(keyPath)));
    expect(result._tag).toBe("Failure");
    expect(readFileSync(keyPath, "utf8")).toBe("not-a-key\n");
  });

  it("creates a key once and decrypts with it after a restart", async () => {
    const keyPath = join(tempDir(), "secrets.key");
    const first = await Effect.runPromise(createSecretsCipher(keyPath));
    const sealed = first.encrypt("sk-test-123456789");
    const second = await Effect.runPromise(createSecretsCipher(keyPath));
    expect(second.decrypt(sealed)).toBe("sk-test-123456789");
  });

  // An unwritable location fell back to an in-memory random key, so keys saved in that
  // session could not be read after a restart.
  it("fails when the keyfile cannot be created", async () => {
    const blocker = join(tempDir(), "file-not-dir");
    writeFileSync(blocker, "");
    const result = await Effect.runPromise(Effect.result(createSecretsCipher(join(blocker, "secrets.key"))));
    expect(result._tag).toBe("Failure");
  });
});
