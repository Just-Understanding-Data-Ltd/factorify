import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { afterEach } from "vitest";
import { type ControlPlaneServerOptions, startControlPlaneServer } from "./index";

/** Decodes a JSON response body with a schema naming just the fields the test reads. */
export const readJson = async <A, I>(response: Response | Promise<Response>, schema: Schema.Codec<A, I>): Promise<A> =>
  Schema.decodePromise(Schema.fromJsonString(schema))(await (await response).text());

/** The value, or a test failure that says what was missing. */
export const must = <A>(value: A | null | undefined, what: string): A => {
  if (value === null || value === undefined) throw new Error(`Expected ${what}`);
  return value;
};

/** The `enqueued` run ids a queue push answers with. */
export const Enqueued = Schema.Struct({ enqueued: Schema.Array(Schema.String) });

/** The job a worker claim answers with, or null when there was nothing to claim. */
export const Claimed = Schema.Struct({
  job: Schema.NullOr(Schema.Struct({ id: Schema.String, current_stage: Schema.String, attempts: Schema.Number })),
});

/** A new webhook trigger and its signing secret, shown only in this answer. */
export const WebhookCreated = Schema.Struct({
  trigger: Schema.Struct({ id: Schema.String, ingestPath: Schema.String }),
  signingSecretOnce: Schema.String,
});

/**
 * Control planes on loopback and a fresh temp folder each, closed and removed after every test
 * of the calling suite.
 */
export const testServers = () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-cp-test-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  /** Starts a control plane whose database (and config.toml) live in `dir`, a new temp folder by default. */
  const boot = async (options: Partial<ControlPlaneServerOptions> & { readonly dir?: string | undefined } = {}) => {
    const { dir = tempDir(), ...overrides } = options;
    const srv = await Effect.runPromise(
      startControlPlaneServer({ host: "127.0.0.1", port: 0, dbPath: join(dir, "control-plane.db"), ...overrides }),
    );
    let open = true;
    const close = async () => {
      if (!open) return;
      open = false;
      await Effect.runPromise(srv.close());
    };
    cleanups.push(close);
    return { srv, dir, base: `http://127.0.0.1:${srv.port}`, close };
  };

  return { boot, tempDir };
};
