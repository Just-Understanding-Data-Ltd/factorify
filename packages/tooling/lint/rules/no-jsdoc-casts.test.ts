import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-jsdoc-casts.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "packages/tooling/lint/rules/notes.mjs");

new RuleTester({ cwd: root }).run("no-jsdoc-casts", rule, {
  valid: [
    { filename, code: "/** @type {ReadonlyArray<string>} */\nconst names = [];" },
    { filename, code: "/** @param {{ any: string }} option @returns {string | undefined} */\nconst read = (option) => option.any;" },
    { filename, code: "// any (plain) comment\nconst a = (1);" },
    // TypeScript ignores JSDoc types in a .ts file.
    { filename: resolve(root, "packages/sdk/src/step.ts"), code: "/** @type {any} */\nconst names = [];" },
  ],
  invalid: [
    { filename, code: "const note = /** @type {Note} */ (row);", errors: [{ messageId: "cast" }] },
    { filename, code: "/** @type {any} */\nconst note = row;", errors: [{ messageId: "any" }] },
    { filename, code: "/** @type {Array<any>} */\nconst notes = [];", errors: [{ messageId: "any" }] },
    { filename, code: "/** @param {*} note */\nconst save = (note) => note;", errors: [{ messageId: "any" }] },
    { filename, code: "/** @param {Function} then */\nconst run = (then) => then();", errors: [{ messageId: "any" }] },
    { filename, code: "/** @param {Row} row @returns {row is Note} */\nconst isNote = (row) => true;", errors: [{ messageId: "predicate" }] },
    { filename, code: "/** @overload @param {string} a @returns {string} */\nfunction f(a) { return a; }", errors: [{ messageId: "overload" }] },
  ],
});
