import { API } from "typescript/sync";
import { afterAll, expect, it } from "vitest";
import { checkDependencyCycles, checkOwnership, schemaTables } from "./project";

const typescript = new API();
afterAll(() => typescript.close());

it("discovers multiline renamed and namespaced table factories for ownership comparison", () => {
  const path = "packages/domains/notes/src/schema.ts";
  const tables = schemaTables(
    typescript,
    path,
    "import { sqliteTable as table } from 'drizzle-orm/sqlite-core'; export const notes = table(\n 'notes', {});",
  );
  expect(tables).toEqual([{ name: "notes", owner: "notes", path }]);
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
      "import * as sqlite from 'drizzle-orm/sqlite-core'; sqlite['sqliteTable']('notes', {});",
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
  const notes = { name: "notes", owner: "notes", path: "packages/domains/notes/src/schema.ts" };
  const copy = { name: "notes", owner: "queues", path: "packages/domains/queues/src/schema.ts" };
  expect(checkOwnership([notes])).toEqual([]);
  expect(checkOwnership([notes, copy])).toEqual([
    "packages/domains/queues/src/schema.ts: table notes is already declared in packages/domains/notes/src/schema.ts",
  ]);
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
