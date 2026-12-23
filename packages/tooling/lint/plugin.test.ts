import { expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { Schema } from "effect";

const decodeJsonObject = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));
const decodeJsPlugins = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ jsPlugins: Schema.Array(Schema.String) })),
);
const root = resolve(import.meta.dirname, "../../..");
const oxlint = resolve(dirname(createRequire(import.meta.url).resolve("oxlint/package.json")), "bin/oxlint");

/** The repository's .oxlintrc.json with its plugin paths made absolute, for a fixture copy. */
const fixtureOxlintConfig = async (root: string): Promise<string> => {
  const text = await readFile(join(root, ".oxlintrc.json"), "utf8");
  return JSON.stringify({
    ...decodeJsonObject(text),
    jsPlugins: decodeJsPlugins(text).jsPlugins.map((path) => resolve(root, path)),
  });
};
const decodeOxlintReport = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      diagnostics: Schema.Array(
        Schema.Struct({
          code: Schema.String,
          filename: Schema.String,
          message: Schema.String,
          labels: Schema.Array(Schema.Struct({ span: Schema.Struct({ line: Schema.Number }) })),
        }),
      ),
    }),
  ),
);

/** Real Oxlint over a fixture repository, with the real configuration. */
const lintFixture = (cwd: string, args: ReadonlyArray<string>) =>
  spawnSync(process.execPath, [oxlint, ...args], { cwd, encoding: "utf8", timeout: 20_000 });

/** Each test starts Oxlint, up to three times, which is slow to load on a busy machine. */
const LINTING_MS = 60_000;

const writeFixture = async (fixture: string, files: Readonly<Record<string, string>>) => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(fixture, path)), { recursive: true });
    await writeFile(join(fixture, path), content);
  }
};

it("reports the configured rules through real Oxlint, where each problem is", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "factorify-lint-"));
  try {
    await writeFixture(fixture, {
      "pnpm-workspace.yaml": "packages:\n  - packages/domains/*\n",
      ".oxlintrc.json": await fixtureOxlintConfig(root),
      "packages/domains/notes/package.json": JSON.stringify({ name: "@factorify/notes" }),
      "packages/domains/notes/src/service.ts":
        "// A service that throws.\nthrow new Error('bad');\nexport type Handler = () => Promise<any>;\n",
      "packages/domains/notes/src/service.test.ts":
        "export type FixtureInput = any;\n// A hidden one, which only the types show.\nexport const first: { id: string } = new Array(1)[0];\n",
      "packages/application/src/control-plane/notes.ts":
        "export const raw = (db: { select: () => { from: (t: object) => object } }, t: object) => db.select().from(t);\n",
      "apps/control-plane/src/index.ts": "export { notes } from '@factorify/notes';\n",
      "apps/workbench/src/page.ts": "export { eq } from 'drizzle-orm';\n",
    });
    const result = lintFixture(fixture, ["apps", "packages", "--format", "json", "--quiet", "--threads", "1"]);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    const found = decodeOxlintReport(result.stdout).diagnostics.map(
      ({ code, filename, labels }) => `${filename}:${labels[0]?.span.line} ${/\(([^)]+)\)/.exec(code)?.[1]}`,
    );
    expect(found.sort()).toEqual([
      "apps/control-plane/src/index.ts:1 import-boundaries",
      "apps/workbench/src/page.ts:1 import-boundaries",
      "packages/application/src/control-plane/notes.ts:1 no-raw-db-outside-domains",
      "packages/domains/notes/src/service.test.ts:1 no-explicit-any",
      "packages/domains/notes/src/service.test.ts:3 no-unsafe-assignment",
      "packages/domains/notes/src/service.ts:2 effect-core",
      "packages/domains/notes/src/service.ts:3 no-explicit-any",
    ]);

    // The rules know which package a file is in from wherever Oxlint is started.
    const nested = lintFixture(join(fixture, "apps/workbench"), [
      "src/page.ts", "--config", join(fixture, ".oxlintrc.json"), "--format", "json", "--quiet",
    ]);
    expect(nested.status, nested.stderr || nested.stdout).toBe(1);
    expect(decodeOxlintReport(nested.stdout).diagnostics[0]?.code).toContain("import-boundaries");

    await writeFixture(fixture, {
      "packages/domains/notes/src/service.ts": "export type Handler = () => Promise<{ id: string }>;\n",
      "packages/domains/notes/src/service.test.ts": "export type FixtureInput = { readonly id: string };\n",
      "packages/application/src/control-plane/notes.ts": "export { notes } from '@factorify/notes';\n",
      "apps/control-plane/src/index.ts":
        "export { makeEventBus } from '@factorify/application/control-plane';\n",
      "apps/workbench/src/page.ts": "export { Effect } from 'effect';\n",
    });
    const valid = lintFixture(fixture, ["apps", "packages", "--deny-warnings"]);
    expect(valid.status, valid.stderr || valid.stdout).toBe(0);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}, LINTING_MS);

it("enforces tiered factorify/max-file-lines with SOLID/DRY/KISS and subagent guidance", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "factorify-max-lines-"));
  try {
    await mkdir(join(fixture, "packages/domains/notes/src"), { recursive: true });
    await mkdir(join(fixture, "apps/control-plane/src"), { recursive: true });
    await writeFile(
      join(fixture, "pnpm-workspace.yaml"),
      "packages:\n  - packages/domains/*\n",
    );
    await writeFile(join(fixture, ".oxlintrc.json"), await fixtureOxlintConfig(root));
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";

    // 801 code lines in a normal module fails the 800-line module tier
    await writeFile(join(fixture, "packages/domains/notes/src/bloated.ts"), lines(801));
    // 900 code lines in a test file passes the 2,000-line test tier
    await writeFile(join(fixture, "packages/domains/notes/src/ok.test.ts"), lines(900));
    // 900 code lines in a composition root passes the 2,000-line composition tier
    await writeFile(join(fixture, "apps/control-plane/src/index.ts"), lines(900));

    const result = lintFixture(fixture, ["apps", "packages", "--format", "json", "--quiet", "--threads", "1"]);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    const output = decodeOxlintReport(result.stdout);
    const maxLineDiags = output.diagnostics.filter((d) =>
      d.code.includes("max-file-lines"),
    );
    expect(maxLineDiags).toHaveLength(1);
    expect(maxLineDiags[0]?.filename).toBe("packages/domains/notes/src/bloated.ts");
    expect(maxLineDiags[0]?.message).toContain("SOLID, DRY, and KISS");
    expect(maxLineDiags[0]?.message).toContain("2-3 subagents");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}, LINTING_MS);

it("oxlint enforces URL-synced DataTable sort, filter, and pagination state", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "factorify-dt-url-"));
  try {
    await mkdir(join(fixture, "apps/workbench/src/features/runs"), { recursive: true });
    await writeFile(
      join(fixture, ".oxlintrc.json"),
      JSON.stringify({
        jsPlugins: [resolve(import.meta.dirname, "plugin.mjs")],
        rules: { "factorify/datatable-url-state": "error" },
      }),
    );

    // Violates: reads local model.sortKey / model.page without URL routing
    await writeFile(
      join(fixture, "apps/workbench/src/features/runs/bad-table.ts"),
      [
        "export const renderBad = (h: any, model: any, DataTable: any) =>",
        "  DataTable(h, {",
        "    rows: [],",
        "    rowKey: (r: any) => r.id,",
        "    columns: [],",
        "    sort: { sortKey: model.sortKey, sortDir: model.sortDir, onSort: () => null },",
        "    pagination: { mode: 'offset', page: model.page, pageSize: 25, totalCount: 0, onPageChange: () => null },",
        "  });",
      ].join("\n") + "\n",
    );

    // Passes: reads URL-backed tableUrl + imports readTableUrlState
    await writeFile(
      join(fixture, "apps/workbench/src/features/runs/good-table.ts"),
      [
        "import { readTableUrlState } from '@wb/lib/table-url-state';",
        "export const renderGood = (h: any, DataTable: any) => {",
        "  const tableUrl = readTableUrlState(h.props);",
        "  return DataTable(h, {",
        "    rows: [],",
        "    rowKey: (r: any) => r.id,",
        "    columns: [],",
        "    sort: { sortKey: tableUrl.sortKey, sortDir: tableUrl.sortDir, onSort: () => null },",
        "    pagination: { mode: 'offset', page: tableUrl.page, pageSize: tableUrl.pageSize, totalCount: 0, onPageChange: () => null },",
        "  });",
        "};",
      ].join("\n") + "\n",
    );

    const result = lintFixture(fixture, ["apps", "--format", "json", "--quiet", "--threads", "1"]);
    expect(result.status, result.stderr || result.stdout).toBe(1);
    const output = decodeOxlintReport(result.stdout);
    const dtDiags = output.diagnostics.filter((d) =>
      d.code.includes("datatable-url-state"),
    );
    expect(dtDiags.length).toBeGreaterThanOrEqual(3);
    expect(dtDiags.every((d) => d.filename === "apps/workbench/src/features/runs/bad-table.ts")).toBe(true);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}, LINTING_MS);
