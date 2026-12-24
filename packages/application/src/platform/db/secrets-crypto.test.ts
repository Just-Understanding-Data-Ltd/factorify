import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { beforeEach } from "vitest";
import { tempDir } from "@factorify/testing/testing";
import { createSecretsCipher } from "./secrets-crypto";

// A key in the environment would be used instead of the keyfile.
beforeEach(() => void vi.stubEnv("FACTORIFY_SECRETS_KEY", ""));

describe("secrets keyfile", () => {
  // A new key in its place would make every saved provider key undecryptable.
  it.effect("refuses a malformed keyfile and never overwrites it", () => Effect.gen(function* () {
    const keyPath = join(tempDir(), "secrets.key");
    writeFileSync(keyPath, "not-a-key\n");
    const result = yield* Effect.result(createSecretsCipher(keyPath));
    expect(result._tag).toBe("Failure");
    expect(readFileSync(keyPath, "utf8")).toBe("not-a-key\n");
  }));

  it.effect("creates a key once and decrypts with it after a restart", () => Effect.gen(function* () {
    const keyPath = join(tempDir(), "secrets.key");
    const first = yield* createSecretsCipher(keyPath);
    const sealed = first.encrypt("sk-test-123456789");
    const second = yield* createSecretsCipher(keyPath);
    expect(second.decrypt(sealed)).toBe("sk-test-123456789");
  }));

  // A key that lives only in memory could not read the saved keys after a restart.
  it.effect("fails when the keyfile cannot be created", () => Effect.gen(function* () {
    const blocker = join(tempDir(), "file-not-dir");
    writeFileSync(blocker, "");
    const result = yield* Effect.result(createSecretsCipher(join(blocker, "secrets.key")));
    expect(result._tag).toBe("Failure");
  }));

  it.effect("reads what it has stored since the start, and nothing that was changed", () => Effect.gen(function* () {
    vi.stubEnv("FACTORIFY_SECRETS_KEY", "0123456789abcdef".repeat(4));
    const cipher = yield* createSecretsCipher();
    const stored = "v1:210aff12fee0c8142bd864be:3c136d83dc838e82a506c6dff17c5f58:f929186a082103cffb18ae2da3f515238e";
    expect(cipher.decrypt(stored)).toBe("sk-Schlüssel-鍵");
    expect(cipher.encrypt("sk-Schlüssel-鍵")).toMatch(/^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]{34}$/);

    const [version, iv, tag = "", data = ""] = stored.split(":");
    const changed = (hex: string) => `${hex.startsWith("0") ? "1" : "0"}${hex.slice(1)}`;
    expect(cipher.decrypt([version, iv, changed(tag), data].join(":"))).toBeNull();
    expect(cipher.decrypt([version, iv, tag, changed(data)].join(":"))).toBeNull();
  }));
});

describe("the hint of a secret", () => {
  it.effect("shows no more of it than it hides, and enough of a long one to tell which it is", () => Effect.gen(function* () {
    const { maskKey } = yield* createSecretsCipher(":memory:");
    for (const secret of ["abcdefghi", "hook-12345", "sk-local-1", "my-hook-2026", "sk-ant-0123456789ab"]) {
      expect(maskKey(secret).replace("••••", "").length, maskKey(secret)).toBeLessThanOrEqual(secret.length / 2);
    }
    expect(maskKey("sk-ant-0123456789abc")).toBe("sk-ant••••9abc");
  }));
});
