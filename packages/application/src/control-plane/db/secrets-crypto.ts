import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { ControlPlaneError } from "../schemas";

const CIPHER_PREFIX = "v1:";

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const hexToBytes = (hex: string): Uint8Array => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
};

/**
 * Separate AES-256-GCM encryption key for BYOK provider API keys.
 * Key material is stored in its own mode-0600 keyfile (~/.config/factorify/secrets.key)
 * or FACTORIFY_SECRETS_KEY (64 hex chars), strictly isolated from OAuth tokens and RunManifests.
 */
export interface SecretsCipher {
  readonly encrypt: (plaintext: string) => string;
  readonly decrypt: (ciphertext: string) => string | null;
  readonly maskKey: (plaintext: string) => string;
}

const KEY_HEX = /^[0-9a-fA-F]{64}$/;

const keyError = (message: string) => new ControlPlaneError({ code: "db_error", message });

/**
 * Load the key, or create it once. Every failure stops startup: a guessed or replaced key
 * makes every saved provider key undecryptable, so a bad keyfile is never overwritten and an
 * unwritable location never falls back to a key that dies with the process.
 */
const resolveOrCreateKeyBytes = (keyPath?: string): Effect.Effect<Uint8Array, ControlPlaneError> =>
  Effect.gen(function* () {
    const envHex = process.env.FACTORIFY_SECRETS_KEY?.trim();
    if (envHex) {
      if (!KEY_HEX.test(envHex)) {
        return yield* keyError("FACTORIFY_SECRETS_KEY must be 64 hex characters");
      }
      return hexToBytes(envHex);
    }
    if (keyPath === ":memory:") {
      return randomBytes(32);
    }
    const target = keyPath ?? join(homedir(), ".config", "factorify", "secrets.key");
    if (existsSync(target)) {
      const raw = yield* Effect.try({
        try: () => readFileSync(target, "utf8").trim(),
        catch: (err) => keyError(`Cannot read the secrets keyfile ${target}: ${String(err)}`),
      });
      if (!KEY_HEX.test(raw)) {
        return yield* keyError(
          `The secrets keyfile ${target} is not a 64 hex character key. Restore it from backup; it was not replaced, because a new key cannot decrypt saved provider keys.`,
        );
      }
      return hexToBytes(raw);
    }
    const fresh = randomBytes(32);
    yield* Effect.try({
      try: () => {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, `${bytesToHex(fresh)}\n`, { mode: 0o600, flag: "wx" });
      },
      catch: (err) => keyError(`Cannot create the secrets keyfile ${target}: ${String(err)}`),
    });
    // Best effort on filesystems without POSIX modes; the file was created with 0600.
    yield* Effect.try({ try: () => chmodSync(target, 0o600), catch: () => undefined }).pipe(Effect.ignore);
    return fresh;
  });

export const maskSecretKey = (plaintext: string): string => {
  const trimmed = plaintext.trim();
  if (trimmed.length <= 8) return "••••";
  const prefix = trimmed.slice(0, Math.min(6, trimmed.indexOf("-") > 0 ? trimmed.indexOf("-") + 4 : 4));
  const suffix = trimmed.slice(-4);
  return `${prefix}••••${suffix}`;
};

export const createSecretsCipher = (keyPath?: string): Effect.Effect<SecretsCipher, ControlPlaneError> =>
  Effect.map(resolveOrCreateKeyBytes(keyPath), (key): SecretsCipher => {
    const decoder = new TextDecoder();
    return {
      encrypt: (plaintext: string): string => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const p1 = cipher.update(plaintext, "utf8");
        const p2 = cipher.final();
        const enc = new Uint8Array(p1.length + p2.length);
        enc.set(p1, 0);
        enc.set(p2, p1.length);
        const tag = cipher.getAuthTag();
        return `${CIPHER_PREFIX}${bytesToHex(iv)}:${bytesToHex(tag)}:${bytesToHex(enc)}`;
      },
      decrypt: (ciphertext: string): string | null => {
        if (!ciphertext.startsWith(CIPHER_PREFIX)) return null;
        const parts = ciphertext.slice(CIPHER_PREFIX.length).split(":");
        const [ivHex, tagHex, dataHex] = parts;
        if (parts.length !== 3 || ivHex === undefined || tagHex === undefined || dataHex === undefined) return null;
        try {
          const iv = hexToBytes(ivHex);
          const tag = hexToBytes(tagHex);
          const data = hexToBytes(dataHex);
          const decipher = createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAuthTag(tag);
          const d1 = decipher.update(data);
          const d2 = decipher.final();
          const combined = new Uint8Array(d1.length + d2.length);
          combined.set(d1, 0);
          combined.set(d2, d1.length);
          return decoder.decode(combined);
        } catch {
          return null;
        }
      },
      maskKey: maskSecretKey,
    };
  });
