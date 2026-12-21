import { expect, it } from "vitest";
import { remoteMigrationBundle } from "./d1-remote-migrations";
it("preserves complete trigger bodies and orders pending migrations with their ledger entries", () => {
  const trigger =
    "CREATE TRIGGER guard BEFORE INSERT ON ledger BEGIN SELECT CASE WHEN NEW.amount<0 THEN RAISE(ABORT,'invalid') END; SELECT 1; END;";
  const sql = remoteMigrationBundle(
    [
      { name: "002/migration.sql", sql: trigger },
      {
        name: "001/migration.sql",
        sql: "CREATE TABLE ledger(amount INTEGER);",
      },
    ],
    [],
  );
  expect(sql).toContain(trigger);
  expect(sql.indexOf("CREATE TABLE")).toBeLessThan(
    sql.indexOf("CREATE TRIGGER"),
  );
  expect(sql.indexOf("'001/migration.sql'")).toBeLessThan(
    sql.indexOf("CREATE TRIGGER"),
  );
  expect(sql).toContain(
    "INSERT INTO d1_migrations (name) VALUES ('002/migration.sql');",
  );
});
it("skips applied files and safely quotes migration names", () => {
  expect(
    remoteMigrationBundle([{ name: "done", sql: "ALREADY APPLIED" }], ["done"]),
  ).toBe("");
  expect(
    remoteMigrationBundle([{ name: "it's.sql", sql: "SELECT 1;" }], []),
  ).toContain("'it''s.sql'");
});
it("refuses ambiguous duplicate migration identities before importing", () => {
  expect(() =>
    remoteMigrationBundle(
      [
        { name: "same", sql: "SELECT 1;" },
        { name: "same", sql: "SELECT 2;" },
      ],
      [],
    ),
  ).toThrow("Duplicate D1 migration name");
});
