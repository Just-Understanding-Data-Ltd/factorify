import { expect, it } from "vitest";
import { checkDependencyCycles, checkDomainNames, checkOwnership, schemaTables } from "./project";

it("discovers multiline renamed and namespaced table factories for ownership comparison", () => {
  const path = "packages/domains/notes/src/schema.ts";
  const tables = schemaTables(
    path,
    "import { sqliteTable as table } from 'drizzle-orm/sqlite-core'; export const notes = table(\n 'notes', {});",
  );
  expect(tables).toEqual([{ name: "notes", owner: "notes", path }]);
  expect(
    schemaTables(
      path,
      "import * as sqlite from 'drizzle-orm/sqlite-core'; export const notes = sqlite.sqliteTable('notes', {});",
    ),
  ).toEqual(tables);
  expect(
    schemaTables(
      path,
      "import * as sqlite from 'drizzle-orm/sqlite-core'; sqlite['sqliteTable']('notes', {});",
    ),
  ).toEqual(tables);
  expect(
    schemaTables(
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
