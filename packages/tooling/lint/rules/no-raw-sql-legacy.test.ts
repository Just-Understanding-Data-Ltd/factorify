import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { SQL_STATEMENT } from "./no-raw-sql.mjs";

const root = resolve(import.meta.dirname, "../../../..");
const config = JSON.parse(readFileSync(resolve(root, ".oxlintrc.json"), "utf8"));
const setting = config.rules["agent-kit/no-raw-sql"];
const legacy: ReadonlyArray<string> = Array.isArray(setting) ? setting[1].legacy : [];

// The legacy list names modules still on hand-written SQL. It may only shrink: a module that has
// moved to Drizzle, or been deleted, must leave the list, so nothing new can hide behind it.
it("lists only modules that still exist and still hold hand-written SQL", () => {
  expect(legacy.length).toBeGreaterThan(0);
  for (const path of legacy) {
    const file = resolve(root, path);
    expect(existsSync(file), `${path} no longer exists: remove it from the legacy list`).toBe(true);
    const literals = readFileSync(file, "utf8").match(/`[^`]*`|"[^"\n]*"|'[^'\n]*'/g) ?? [];
    const hasSql = literals.some((literal) => SQL_STATEMENT.test(literal.slice(1, -1)));
    expect(hasSql, `${path} holds no SQL any more: remove it from the legacy list`).toBe(true);
  }
});
