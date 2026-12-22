import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-overloads.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "packages/sdk/src/step.ts");
const reviewed = [{ reviewed: ["packages/sdk/src/step.ts#step"] }];
const OVERLOADED = "export function step(name: string): string; export function step(name: number): number; export function step(name: string | number) { return name; }";

new RuleTester({ cwd: root }).run("no-overloads", rule, {
  valid: [
    { filename, code: "export function step(name: string | number) { return name; }" },
    { filename, code: OVERLOADED, options: reviewed },
    { filename, code: "abstract class Shape { abstract area(): number; }" },
  ],
  invalid: [
    { filename, code: OVERLOADED, errors: [{ messageId: "overload" }, { messageId: "overload" }] },
    { filename: resolve(root, "packages/sdk/src/other.ts"), code: OVERLOADED, options: reviewed, errors: 2 },
    { filename, code: "class Notes { get(id: string): Note; get(id: number): Note; get(id: string | number) { return find(id); } }", errors: 2 },
  ],
});
