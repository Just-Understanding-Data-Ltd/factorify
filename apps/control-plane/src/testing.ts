import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { signWebhookPayload } from "@domains/factories/testing";
import { makeLocalFileMover, noNameLookup, registerVerticalPlugin, type SqliteDb, sweepControlPlane } from "@factorify/application/control-plane";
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
const EXAMPLE_FACTORY = {
  id: "example-editorial",
  name: "Article",
  version: "1.0.0",
  outputType: "text/markdown",
  workflow: { name: "article", version: 1 },
  defaultRubricId: "article-rubric",
  approvalMode: "needs_human_approve",
} as const;
const EXAMPLE_PLUGIN = {
  id: "example",
  name: "Example",
  version: "1.0.0",
  rubrics: [{ id: "article-rubric", name: "Article rubric", version: "1.0.0", passThreshold: 85, criteriaJson: "[]" }],
  factories: [EXAMPLE_FACTORY],
  arms: [],
};

/** Registers factories that carry out `article@1`, for tests that only need their runs. */
export const addFactories = (db: SqliteDb, ...ids: ReadonlyArray<string>) =>
  Effect.runPromise(registerVerticalPlugin(db, { ...EXAMPLE_PLUGIN, id: "test", factories: ids.map((id) => ({ ...EXAMPLE_FACTORY, id, name: id })) }));

/** Adds active arms to a factory, whose settings are empty unless they are given. */
export const addArms = (
  db: SqliteDb,
  factoryId: string,
  ...arms: ReadonlyArray<{ readonly id: string; readonly slug?: string; readonly trials?: number; readonly reward?: number; readonly config?: object }>
) => {
  const add = db.raw.prepare(`INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?, 'then')`);
  for (const { id, slug = id, trials = 0, reward = 0, config = {} } of arms) add.run(id, factoryId, slug, trials, reward, JSON.stringify(config));
};

/** Adds a run's film that is in R2. */
export const addFilmInR2 = (db: SqliteDb, runId: string, filename: string, key = `runs/${runId}/${filename}`) =>
  db.raw
    .prepare(
      `INSERT INTO artifacts (id, run_id, filename, mime_type, backend, storage_key, uri, sha256, bytes, created_at)
       VALUES ('a1', ?1, ?2, 'video/mp4', 'cloudflare-r2', ?3, 'r2://media/' || ?3, 'x', 100, '2026-12-21T00:00:00Z')`,
    )
    .run(runId, filename, key);

/** Puts a run on the default queue. `more` can name another factory, or an arm. */
export const pushRun = (base: string, runId: string, more: object = {}) =>
  postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", ...more, items: [{ runId, title: runId, payloadJson: "{}" }] });

/** Sends a webhook something, signed with its secret. */
export const deliver = (base: string, { trigger, signingSecretOnce }: typeof WebhookCreated.Type, payload: object, headers: Readonly<Record<string, string>> = {}) =>
  postJson(`${base}${trigger.ingestPath}`, payload, { "x-factorify-signature": signWebhookPayload(JSON.stringify(payload), signingSecretOnce), ...headers });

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

/** A receiver on this machine, which keeps what it is sent and says so to whoever waits for it. */
export const receiver = async () => {
  const got: Array<{ readonly body: string; readonly signature: string | undefined; readonly event: string | undefined }> = [];
  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const header = (name: string) => {
        const value = request.headers[name];
        return typeof value === "string" ? value : undefined;
      };
      got.push({ body: Buffer.concat(chunks).toString("utf8"), signature: header("x-factorify-signature"), event: header("x-factorify-event") });
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const address: AddressInfo | string | null = server.address();
  return { got, url: `http://127.0.0.1:${address !== null && typeof address === "object" ? address.port : 0}/hooks/factorify` };
};

/** A folder of verticals holding one factory of the workflow `article@1`, `example-editorial`, with more settings when it is given any. */
export const exampleVerticals = (more: object = {}): string => {
  const dir = tempDir();
  mkdirSync(join(dir, "example"));
  const plugin = { ...EXAMPLE_PLUGIN, factories: [{ ...EXAMPLE_FACTORY, ...more }] };
  writeFileSync(join(dir, "example", "index.mjs"), `export default ${JSON.stringify(plugin)};`);
  return dir;
};

/**
 * A control plane on loopback with `example-editorial`, closed with the test. Its database, config.toml and secrets
 * key live in `dir`, a new temporary folder by default. It knows the name of no webhook's receiver unless it is told how.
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
      // No test asks a name server where a webhook's receiver is.
      webhookNameLookup: noNameLookup,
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
