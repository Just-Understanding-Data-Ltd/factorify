// @ts-check
import { exceptions, fileContext, importVisitors, isTestFile } from "../context.mjs";

const SQLITE_DRIVERS = new Set(["node:sqlite", "better-sqlite3", "bun:sqlite"]);

/** An SQL statement, written the way this codebase writes them (upper-case keywords). */
export const SQL_STATEMENT =
  /^\s*(?:SELECT\b[\s\S]*\bFROM\b|INSERT\s+(?:OR\s+\w+\s+)?INTO\b|REPLACE\s+INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b|WITH\s+(?:RECURSIVE\s+)?\w+\s+AS\s*\(|CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\b|ALTER\s+TABLE\b|DROP\s+(?:TABLE|INDEX|TRIGGER|VIEW)\b|PRAGMA\s|BEGIN(?:\s+IMMEDIATE)?\s*;?\s*$|COMMIT\s*;?\s*$|ROLLBACK\s*;?\s*$|VACUUM\b)/;

/**
 * Database access goes through Drizzle tables and services owned by a domain. Outside
 * packages/domains/<owner>/src there is no SQLite driver and no hand-written SQL, so there are no
 * hand-decoded rows either. Modules still on hand-written SQL are listed in the rule's `legacy`
 * option until they move to Drizzle; exceptions.test.ts keeps that list shrinking.
 * @type {import('../types.ts').Rule}
 */
const rule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: { legacy: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    docs: {
      description: "Ban SQLite drivers and hand-written SQL outside domain packages; use the owning domain's Drizzle service.",
    },
    messages: {
      driver: "Do not open SQLite with '{{specifier}}' here. Use the owning domain's Drizzle tables and service.",
      sql: "Do not write SQL here. Query through the owning domain's Drizzle tables and service in packages/domains.",
    },
  },
  create(context) {
    const { path, owner } = fileContext(context);
    if (
      owner !== undefined ||
      exceptions(context, "legacy").has(path) ||
      isTestFile(path) ||
      path.endsWith("/testing.ts") ||
      path.startsWith("packages/tooling/")
    )
      return {};

    /** @param {import('../types.ts').AstNode} node @param {string} text */
    const checkText = (node, text) => {
      if (SQL_STATEMENT.test(text)) context.report({ node, messageId: "sql" });
    };

    return {
      ...importVisitors((specifier, node) => {
        if (SQLITE_DRIVERS.has(specifier)) context.report({ node, messageId: "driver", data: { specifier } });
      }),
      Literal(node) {
        if (typeof node.value === "string") checkText(node, node.value);
      },
      TemplateLiteral(node) {
        checkText(node, node.quasis.map((q) => q.value.cooked ?? q.value.raw).join("?"));
      },
    };
  },
};

export default rule;
