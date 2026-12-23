import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Schema } from "effect";
import { afterAll, beforeAll, expect, it } from "vitest";
import { EFFECT_ERRORS } from "./pinned";

const root = resolve(import.meta.dirname, "../../..");
const require = createRequire(import.meta.url);
const effectTsgo = dirname(require.resolve("@effect/tsgo/package.json"));
const cli = join(effectTsgo, "dist/effect-tsgo.cjs");
/** What `pnpm type-check` runs and .vscode/settings.json names. */
const tsc = join(dirname(require.resolve("typescript/package.json")), "bin/tsc");

const decodeTsconfig = Schema.decodeSync(Schema.fromJsonString(
  Schema.Struct({
    compilerOptions: Schema.Struct({
      plugins: Schema.Array(
        Schema.Struct({ name: Schema.String, diagnosticSeverity: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
      ),
    }),
  }),
));
const decodeReport = Schema.decodeSync(Schema.fromJsonString(
  Schema.Struct({
    diagnostics: Schema.Array(Schema.Struct({ name: Schema.String, severity: Schema.String })),
    summary: Schema.Struct({ filesChecked: Schema.Number, errors: Schema.Number, warnings: Schema.Number }),
  }),
));
const ServerMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
  method: Schema.optionalKey(Schema.String),
  // Each method has its own shapes; the test only searches the text of the diagnostics.
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Json),
});
const decodeServerMessage = Schema.decodeSync(Schema.fromJsonString(ServerMessage));

const FLOATING = 'import { Effect } from "effect";\nEffect.succeed("unexecuted");\n';
let fixture: string;

/** A project of one file, which extends the repository's tsconfig.json. */
const project = async (name: string, input: string, compilerOptions: Schema.JsonObject = {}) => {
  const directory = join(fixture, name);
  await mkdir(directory);
  const config = join(directory, "tsconfig.json");
  // The root's `exclude` would leave out everything under node_modules.
  await writeFile(config, JSON.stringify({ extends: join(root, "tsconfig.json"), compilerOptions: { types: [], ...compilerOptions }, include: ["input.ts"], exclude: [] }));
  await writeFile(join(directory, "input.ts"), input);
  return { config, input: join(directory, "input.ts") };
};
const run = (args: ReadonlyArray<string>) => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 30_000 });
const diagnose = (config: string) =>
  run([cli, "diagnostics", "--project", config, "--format", "json", "--strict", "--severity", "error,warning"]);

beforeAll(async () => {
  // Inside the checkout, so that the fixture finds `effect`.
  fixture = await mkdtemp(join(root, "node_modules/.effect-diagnostics-"));
});
afterAll(() => rm(fixture, { recursive: true, force: true }));

it("turns on only diagnostics that the installed version has for Effect 4", async () => {
  const { plugins } = decodeTsconfig(await readFile(join(root, "tsconfig.json"), "utf8")).compilerOptions;
  const severities = plugins.find(({ name }) => name === "@effect/language-service")?.diagnosticSeverity ?? {};
  const rules = join(effectTsgo, "docs/rules");
  const supported = new Set(
    (await Promise.all((await readdir(rules)).map((file) => readFile(join(rules, file), "utf8"))))
      .filter((text) => /^\| Effect versions \|.*\bv4\b/m.test(text))
      .flatMap((text) => /^\| Language Service name \| `(\w+)`/m.exec(text)?.[1] ?? []),
  );
  // One that is turned on is pinned too, or somebody could turn it off again.
  expect(Object.keys(severities).sort()).toEqual([...EFFECT_ERRORS].sort());
  expect(EFFECT_ERRORS.filter((name) => !supported.has(name))).toEqual([]);
});

it("fails the type check and the lint for a floating Effect that TypeScript alone accepts", async () => {
  const alone = await project("alone", FLOATING, { plugins: [] });
  const ordinary = run([tsc, "--project", alone.config, "--noEmit"]);
  expect(ordinary.status, ordinary.stderr || ordinary.stdout).toBe(0);

  const bad = await project("bad", FLOATING);
  const typeCheck = run([tsc, "--project", bad.config, "--noEmit"]);
  expect(typeCheck.status, "`pnpm install` patches tsc: run it again").not.toBe(0);
  expect(typeCheck.stdout).toContain("effect(floatingEffect)");
  const lint = diagnose(bad.config);
  expect(lint.status, lint.stderr || lint.stdout).toBe(1);
  const report = decodeReport(lint.stdout);
  expect(report.summary).toMatchObject({ filesChecked: 1, errors: 1 });
  expect(report.diagnostics).toContainEqual({ name: "floatingEffect", severity: "error" });

  const corrected = await project("corrected", 'import { Effect } from "effect";\nexport const program = Effect.succeed("used");\n');
  expect(run([tsc, "--project", corrected.config, "--noEmit"]).status).toBe(0);
  const good = diagnose(corrected.config);
  expect(good.status, good.stderr || good.stdout).toBe(0);
  expect(decodeReport(good.stdout).summary).toMatchObject({ filesChecked: 1, errors: 0, warnings: 0 });
}, 90_000);

it("accepts a service that is made for any type and hands out a text as a number, so factorify/no-generic-services has to refuse it", async () => {
  const { config, input } = await project("generic", [
    'import { Context, Effect } from "effect";',
    'const box = <A>() => Context.Service<"Box", { readonly get: () => A }>("Box");',
    "const asked = Effect.map(box<number>(), ({ get }) => get());",
    'const count: number = Effect.runSync(Effect.provideService(asked, box<string>(), { get: () => "many" }));',
    "console.log(typeof count);",
  ].join("\n"));
  const typeCheck = run([tsc, "--project", config, "--noEmit"]);
  expect(typeCheck.status, typeCheck.stdout).toBe(0);
  const ran = run(["--import", "tsx", input]);
  expect(ran.stdout, ran.stderr).toBe("string\n");
}, 45_000);

it("fails the type check for a diagnostic whose name is unknown, so that an upgrade cannot drop one unseen", async () => {
  const renamed = await project("renamed", "export const a = 1;\n", {
    plugins: [{ name: "@effect/language-service", diagnosticSeverity: { floatingEffects: "error" } }],
  });
  const typeCheck = run([tsc, "--project", renamed.config, "--noEmit"]);
  expect(typeCheck.status).not.toBe(0);
  expect(typeCheck.stdout).toContain("floatingEffects");
}, 45_000);

it("reports the same floating Effect in an editor, through the workspace's language server", async () => {
  const { input } = await project("editor", FLOATING);
  const server = spawn(process.execPath, [tsc, "--lsp", "--stdio"], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((done) => server.once("close", () => done()));
  const answers = new Map<number | string, (message: typeof ServerMessage.Type) => void>();
  let pending = Buffer.alloc(0);
  let stderr = "";
  const send = (message: Schema.JsonObject) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  server.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  server.stdout.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const boundary = pending.indexOf("\r\n\r\n");
      const start = boundary + 4;
      const length = Number(/Content-Length:\s*(\d+)/i.exec(pending.subarray(0, Math.max(boundary, 0)).toString())?.[1]);
      if (boundary < 0 || pending.length < start + length) return;
      const message = decodeServerMessage(pending.subarray(start, start + length).toString());
      pending = pending.subarray(start + length);
      if (message.id === undefined) continue;
      // The server asks its editor for things too, and waits for the answer.
      if (message.method !== undefined) send({ id: message.id, result: null });
      else answers.get(message.id)?.(message);
    }
  });
  let last = 0;
  const request = (method: string, params: Schema.JsonObject) =>
    new Promise<typeof ServerMessage.Type>((done, fail) => {
      const id = ++last;
      const timer = setTimeout(() => fail(new Error(`${method} timed out: ${stderr}`)), 20_000);
      answers.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
      send({ id, method, params });
    });
  try {
    const uri = pathToFileURL(input).href;
    await request("initialize", { processId: process.pid, rootUri: pathToFileURL(root).href, capabilities: { textDocument: { diagnostic: {} } } });
    send({ method: "initialized", params: {} });
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "typescript", version: 1, text: FLOATING } } });
    const response = await request("textDocument/diagnostic", { textDocument: { uri } });
    expect(JSON.stringify(response), stderr).toContain("effect(floatingEffect)");
  } finally {
    server.stdin.end();
    server.kill();
    await closed;
  }
}, 45_000);
