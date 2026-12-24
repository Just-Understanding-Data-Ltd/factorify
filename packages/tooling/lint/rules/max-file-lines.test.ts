import { resolve } from "node:path";
import rule from "./max-file-lines.mjs";
import { root, tester } from "./testing";

const filename = resolve(root, "packages/domains/notes/src/service.ts");
const code = (lines: number) => Array.from({ length: lines }, (_, index) => `export const v${index} = ${index};`);

tester.run("max-file-lines", rule, {
  valid: [{ filename, code: ["// Says why.", "/**", " * Says more.", " */", "", ...code(800), "/* the end */"].join("\n") }],
  invalid: [
    { filename, code: ["// Says why.", ...code(801)].join("\n"), errors: [{ messageId: "tooManyLines", line: 802 }] },
    // What looks like a comment in a template string is text.
    { filename, code: ["export const glob = `", "src/*`;", "", ...code(801)].join("\n"), errors: [{ messageId: "tooManyLines", line: 802 }] },
  ],
});
