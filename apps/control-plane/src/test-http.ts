import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepControlPlane } from "@tx-agent-kit/application/control-plane";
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

/** A factory of JSON stages: a draft, a review and a command. */
const STAGED_PLUGIN = {
  id: "example",
  name: "Staged example",
  version: "1.0.0",
  rubrics: [{ id: "staged-rubric", name: "Staged rubric", version: "1.0.0", passThreshold: 85, criteriaJson: "[]" }],
  factories: [
    {
      id: "example-editorial",
      name: "Staged article",
      version: "1.0.0",
      outputType: "text/markdown",
      defaultRubricId: "staged-rubric",
      approvalMode: "needs_human_approve",
      stagesJson: JSON.stringify([
        { id: "draft", kind: "generate", run: { agent: { prompt: "Write about {{title}}" } } },
        { id: "human-review", kind: "human-review", dependsOn: ["draft"], rewindTo: "draft" },
        { id: "publish", kind: "publish", dependsOn: ["human-review"], run: { command: ["true"] } },
      ]),
    },
  ],
  arms: [{ id: "arm-staged", factoryId: "example-editorial", slug: "baseline", status: "active", configJson: "{}" }],
};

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

  /** Starts a control plane whose database, config.toml and secrets key live in `dir`, a new temp folder by default. */
  const boot = async (options: Partial<ControlPlaneServerOptions> & { readonly dir?: string | undefined } = {}) => {
    const { dir = tempDir(), ...overrides } = options;
    const srv = await Effect.runPromise(
      startControlPlaneServer({ host: "127.0.0.1", port: 0, dbPath: join(dir, "control-plane.db"), secretsKeyPath: join(dir, "secrets.key"), ...overrides }),
    );
    let open = true;
    const close = async () => {
      if (!open) return;
      open = false;
      await Effect.runPromise(srv.close());
    };
    cleanups.push(close);
    /** What the server does by itself every few seconds. */
    const sweep = Effect.suspend(() => sweepControlPlane(srv, new Date()));
    return { srv, dir, base: `http://127.0.0.1:${srv.port}`, close, sweep };
  };

  /** A folder of verticals holding one factory of JSON stages, `example-editorial`. */
  const stagedVerticals = (): string => {
    const dir = tempDir();
    mkdirSync(join(dir, "example"));
    writeFileSync(join(dir, "example", "index.mjs"), `export default ${JSON.stringify(STAGED_PLUGIN)};`);
    return dir;
  };

  return { boot, tempDir, stagedVerticals };
};
