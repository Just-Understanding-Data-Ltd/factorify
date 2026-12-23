import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeLocalFileMover, registerVerticalPlugin, type SqliteDb, sweepControlPlane } from "@factorify/application/control-plane";
import { tempDir } from "@factorify/testing/testing";
import { Effect, Logger, Schema } from "effect";
import { onTestFinished } from "vitest";
import { type ControlPlaneServerOptions, startControlPlaneServer } from "./index";

/** Decodes a JSON response body with a schema naming just the fields the test reads. */
export const readJson = async <A, I>(response: Response | Promise<Response>, schema: Schema.Codec<A, I>): Promise<A> =>
  Schema.decodePromise(Schema.fromJsonString(schema))(await (await response).text());

/** POST a JSON body, with `headers` beside its content type. */
export const postJson = (url: string, body: object, headers: Readonly<Record<string, string>> = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

/** The `enqueued` run ids a queue push answers with. */
export const Enqueued = Schema.Struct({ enqueued: Schema.Array(Schema.String) });

/** The job a worker claim answers with, or null when there was nothing to claim. */
export const Claimed = Schema.Struct({
  job: Schema.NullOr(Schema.Struct({ id: Schema.String, current_stage: Schema.String, attempts: Schema.Number })),
});

export const ScheduleCreated = Schema.Struct({ schedule: Schema.Struct({ id: Schema.String }) });

/** The body of a refusal. */
export const Refused = Schema.Struct({ error: Schema.String, code: Schema.String });

/** A new webhook trigger and its signing secret, shown only in this answer. */
export const WebhookCreated = Schema.Struct({
  trigger: Schema.Struct({ id: Schema.String, ingestPath: Schema.String }),
  signingSecretOnce: Schema.String,
});

/** A factory whose article is drafted, reviewed by a person and published. */
const EXAMPLE_PLUGIN = {
  id: "example",
  name: "Example",
  version: "1.0.0",
  rubrics: [{ id: "article-rubric", name: "Article rubric", version: "1.0.0", passThreshold: 85, criteriaJson: "[]" }],
  factories: [
    {
      id: "example-editorial",
      name: "Article",
      version: "1.0.0",
      outputType: "text/markdown",
      workflow: { name: "article", version: 1 },
      defaultRubricId: "article-rubric",
      approvalMode: "needs_human_approve",
    },
  ],
  arms: [],
};

/** Registers factories that carry out `article@1`, for tests that only need their runs. */
export const addFactories = (db: SqliteDb, ...ids: ReadonlyArray<string>) =>
  Effect.runPromise(
    registerVerticalPlugin(db, {
      ...EXAMPLE_PLUGIN,
      id: "test",
      factories: ids.map((id) => ({ id, name: id, version: "1.0.0", outputType: "text/markdown", workflow: { name: "article", version: 1 }, defaultRubricId: "article-rubric", approvalMode: "needs_human_approve" })),
    }),
  );

/** A worker that can carry out `article@1`, as it calls a control plane over HTTP. */
export const articleWorker = (base: string, workerId: string, token = "") => {
  const post = (path: string, body: object) =>
    postJson(`${base}/v1/workers/${path}`, body, { Authorization: `Bearer ${token}` });
  const register = (capabilities: ReadonlyArray<string> = []) =>
    post("register", { workerId, hostSlug: workerId, name: workerId, capabilities, workflows: ["article@1"], maxConcurrency: 3 });
  const claim = async () => (await readJson(post(`${workerId}/claim`, {}), Claimed)).job;
  /** One of the calls about a run this worker claimed, such as `start-step`. */
  const call = (path: string, runId: string, attempt: number, body: object = {}) =>
    readJson(post(`${workerId}/${path}`, { runId, attempt, ...body }), Schema.Json);
  /** Ends a run as its workflow does, after this step if one is given: an eval when it has a score. */
  const finish = async (runId: string, attempt: number, step?: { readonly score?: number; readonly costMillicents?: number; readonly providerId?: string }) => {
    if (step) {
      const named = { name: "draft", kind: step.score === undefined ? "step" : "eval" };
      await call("start-step", runId, attempt, named);
      await call("finish-step", runId, attempt, { ...named, outcome: { ok: true, value: "The draft" }, durationMs: 5, ...step });
    }
    return call("finish-run", runId, attempt, { outcome: { ok: true, value: null } });
  };
  return { register, claim, call, finish };
};

/** A folder of verticals holding one factory of the workflow `article@1`, `example-editorial`, with more settings when it is given any. */
export const exampleVerticals = (more: object = {}): string => {
  const dir = tempDir();
  mkdirSync(join(dir, "example"));
  const plugin = { ...EXAMPLE_PLUGIN, factories: EXAMPLE_PLUGIN.factories.map((factory) => ({ ...factory, ...more })) };
  writeFileSync(join(dir, "example", "index.mjs"), `export default ${JSON.stringify(plugin)};`);
  return dir;
};

/**
 * A control plane on loopback with `example-editorial`, closed with the test. Its database, config.toml and secrets
 * key live in `dir`, a new temporary folder by default.
 */
export const boot = async (options: Partial<ControlPlaneServerOptions> & { readonly dir?: string | undefined } = {}) => {
  const { dir = tempDir(), ...overrides } = options;
  /** What it has logged. */
  const log: Array<string> = [];
  const keepLog = Logger.make(({ message }) => log.push(String(message)));
  const srv = await Effect.runPromise(
    startControlPlaneServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "control-plane.db"),
      secretsKeyPath: join(dir, "secrets.key"),
      verticalsDir: exampleVerticals(),
      ...overrides,
    }).pipe(Effect.provide(Logger.layer([keepLog], { mergeWithExisting: true }))),
  );
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    await Effect.runPromise(srv.close());
  };
  onTestFinished(close);
  /** What the server does by itself every few seconds. */
  const sweep = Effect.suspend(() => sweepControlPlane(srv, new Date()));
  /** One pass over the files on its disk, as if it were `at`. */
  const moveFiles = (at: Date) => Effect.runPromise(makeLocalFileMover(srv)(at));
  return { srv, dir, base: `http://127.0.0.1:${srv.port}`, log, close, sweep, moveFiles };
};
