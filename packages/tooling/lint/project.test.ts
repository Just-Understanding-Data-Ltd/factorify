import { API } from "typescript/sync";
import { afterAll, expect, it } from "vitest";
import { checkDependencyCycles, checkDomainNames, checkInvariants, checkLinks, checkOwnership, checkRowBuilders, schemaTables } from "./project";

const typescript = new API();
afterAll(() => typescript.close());

it("discovers multiline renamed and namespaced table factories for ownership comparison", () => {
  const path = "packages/domains/notes/src/schema.ts";
  const tables = schemaTables(
    typescript,
    path,
    "import { sqliteTable as table } from 'drizzle-orm/sqlite-core'; export const notes = table(\n 'notes', {});",
  );
  expect(tables).toEqual([{ name: "notes", constant: "notes", path }]);
  expect(
    schemaTables(
      typescript,
      path,
      "import * as sqlite from 'drizzle-orm/sqlite-core'; export const notes = sqlite.sqliteTable('notes', {});",
    ),
  ).toEqual(tables);
  expect(
    schemaTables(
      typescript,
      path,
      "import * as sqlite from 'drizzle-orm/sqlite-core'; export const notes = sqlite['sqliteTable']('notes', {});",
    ),
  ).toEqual(tables);
  expect(
    schemaTables(
      typescript,
      path,
      "const sqlite = { sqliteTable() {} }; sqlite.sqliteTable('fake', {});",
    ),
  ).toEqual([]);
});
it("rejects a table declared twice, naming both places", () => {
  const notes = { name: "notes", constant: "notes", path: "packages/domains/notes/src/schema.ts" };
  const copy = { name: "notes", constant: "notes", path: "packages/domains/queues/src/schema.ts" };
  expect(checkOwnership([notes])).toEqual([]);
  expect(checkOwnership([notes, copy])).toEqual([
    "packages/domains/queues/src/schema.ts: table notes is already declared in packages/domains/notes/src/schema.ts",
  ]);
});
it("rejects a domain whose package is not named after its folder", () => {
  const directory = "packages/domains/notes";
  expect(checkDomainNames([{ directory, name: "@domains/notes" }])).toEqual([]);
  expect(checkDomainNames([{ directory, name: "@factorify/notes" }])).toEqual(["packages/domains/notes/package.json: name it @domains/notes, not @factorify/notes"]);
});
it("rejects cyclic declared dependencies, even if their schema-only edges have no executable import", () => {
  expect(
    checkDependencyCycles({
      application: ["queues", "factories"],
      queues: ["hosts"],
      factories: ["hosts"],
      hosts: [],
    }),
  ).toEqual([]);
  expect(
    checkDependencyCycles({ queues: ["factories"], factories: ["queues"] }),
  ).toEqual(["Circular package dependency: queues -> factories -> queues"]);
  expect(checkDependencyCycles({ queues: ["queues"] })).toEqual([
    "Circular package dependency: queues -> queues",
  ]);
});
it("rejects a rule that its test does not name, and a test that names no rule", () => {
  const design = "docs/tx/design/notes.yml";
  const test = "packages/domains/notes/src/notes.test.ts";
  const rule = (id: string, ref = test) => `  - id: ${id}\n    rule: "Notes are kept."\n    test_ref: ${ref}\n`;
  const check = (rules: string, source: string) =>
    checkInvariants([{ path: design, text: `invariants:\n${rules}\nretention: |\n  None.\n` }], [{ path: test, text: source }]);

  expect(check(rule("INV-NOTES-001") + rule("INV-NOTES-002"), "  // @spec INV-NOTES-001, INV-NOTES-002\nit()")).toEqual([]);
  // Mentioning a rule does not prove it.
  expect(check(rule("INV-NOTES-001"), "// See INV-NOTES-001.")).toEqual([`${design}: INV-NOTES-001 names ${test}, which has no "// @spec INV-NOTES-001"`]);
  expect(check(rule("INV-NOTES-001", "gone.test.ts"), "// @spec INV-NOTES-001")).toEqual([`${design}: INV-NOTES-001 names gone.test.ts, which has no "// @spec INV-NOTES-001"`]);
  expect(check(rule("INV-NOTES-001"), "// @spec INV-NOTES-001\n// @spec INV-NOTES-009")).toEqual([`${test}: there is no rule INV-NOTES-009 in docs/tx/design`]);
  expect(check('  - id: INV-NOTES-001\n    rule: "Notes are kept."\n', "// @spec INV-NOTES-001")).toEqual([`${design}: INV-NOTES-001 names no test. Add its test_ref`]);
  expect(check(rule("INV-NOTES-001") + rule("INV-NOTES-001"), "// @spec INV-NOTES-001")).toEqual([`${design}: INV-NOTES-001 is there twice`]);
});
it("asks for a row builder for every table, in the testing.ts of its domain", () => {
  const path = "packages/domains/notes/src/schema.ts";
  const [testing, notes, noteTags] = ["packages/domains/notes/src/testing.ts", { name: "notes", constant: "notes", path }, { name: "note_tags", constant: "noteTags", path }];
  const check = (text: string) => checkRowBuilders([notes, noteTags], [{ path: testing, text }]);
  expect(check("export const createNotesFactory = rowBuilder(notes);\nexport const createNoteTagsFactory = rowBuilder(noteTags);")).toEqual([]);
  const missing = `${testing}: table note_tags has no row builder. Add \`export const createNoteTagsFactory = rowBuilder(noteTags)\`, and export the file as "./testing"`;
  expect(check("export const createNotesFactory = rowBuilder(notes);")).toEqual([missing]);
  expect(checkRowBuilders([noteTags], [])).toEqual([missing]);
});

it("rejects a link that leads to no file, and one that leads to no heading", () => {
  const runs = "# Runs\n\n## What `stop` does\n\n## Notes\n\n## Notes\n\n```sh\n# Not a heading\n```\n\n[Up](../README.md) and [the second](#notes-1)\n";
  const check = (text: string) =>
    checkLinks([{ path: "README.md", text }, { path: "docs/RUNS.md", text: runs }], ["README.md", "docs/RUNS.md", "packages/sdk/src/index.ts"]);
  expect(check("[a](docs/RUNS.md) [b](docs/RUNS.md#what-stop-does) [c](packages/sdk) [d](https://example.com/a.md#b)\n\n```md\n[e](gone.md)\n```\n")).toEqual([]);
  expect(check("[a](docs/RUN.md) [b](docs/RUNS.md#not-a-heading) [c](#runs)")).toEqual([
    "README.md: it links to docs/RUN.md, which is not there",
    "README.md: it links to docs/RUNS.md#not-a-heading, and docs/RUNS.md has no such heading",
    "README.md: it links to #runs, and README.md has no such heading",
  ]);
});
