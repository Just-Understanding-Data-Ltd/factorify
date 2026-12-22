import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-type-predicate.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "packages/domains/notes/src/service.ts");
const reviewed = [{ reviewed: ["packages/domains/notes/src/service.ts#isBranded"] }];

new RuleTester({ cwd: root }).run("no-type-predicate", rule, {
  valid: [
    { filename, code: "const present = notes.filter((note) => note !== undefined);" },
    { filename, code: "const isStatus = Schema.is(Schema.Literals(STATUSES));" },
    { filename, code: "const isLong = (text: string): boolean => text.length > 9;" },
    { filename, code: "const isBranded = <A>(value: A): value is A & Branded => Brand in value;", options: reviewed },
    { filename, code: "function isBranded(value: Value): value is Branded { return Brand in value; }", options: reviewed },
  ],
  invalid: [
    { filename, code: "const isNote = (value: Value): value is Note => 'body' in value;", errors: [{ messageId: "predicate" }] },
    { filename, code: "function isNote(value: Value): value is Note { return 'body' in value; }", errors: [{ messageId: "predicate" }] },
    { filename, code: "const strings = values.filter((v): v is string => typeof v === 'string');", errors: [{ messageId: "predicate" }] },
    { filename, code: "class Note { isLong(): this is LongNote { return this.length > 9; } }", errors: [{ messageId: "predicate" }] },
    { filename, code: "function check(value: Value): asserts value is Note { if (!value) fail(); }", errors: [{ messageId: "asserts" }] },
    // Being listed does not excuse a guard that never looks.
    { filename, code: "const isBranded = (value: Value): value is Branded => true;", options: reviewed, errors: [{ messageId: "ignores" }] },
    { filename, code: "function isBranded(value: Value): asserts value is Branded { value.check(); }", options: reviewed, errors: [{ messageId: "asserts" }] },
    { filename: resolve(root, "packages/domains/notes/src/other.ts"), code: "const isBranded = (value: Value): value is Branded => Brand in value;", options: reviewed, errors: [{ messageId: "predicate" }] },
  ],
});
