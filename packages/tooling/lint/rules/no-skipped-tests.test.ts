import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-skipped-tests.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "packages/sdk/src/step.test.ts");
const off = (code: string) => ({ filename, code, errors: [{ messageId: "off" }] });

new RuleTester({ cwd: root }).run("no-skipped-tests", rule, {
  valid: [
    { filename, code: "it('saves', () => { expect(rows.skip(1)).toEqual([]); });" },
    { filename, code: "it.each([1, 2])('saves %s', (n) => { expect(n).toBe(n); }, 45000);" },
    { filename, code: "it('saves', { timeout: 9 }, ({ expect }) => { expect(1).toBe(1); });" },
    { filename: resolve(root, "packages/sdk/src/step.ts"), code: "const later = test.skip(1);" },
  ],
  invalid: [
    off("it.skip('saves', () => {});"),
    off("describe.only('saves', () => {});"),
    off("it.todo('saves');"),
    off("it.concurrent.skip('saves', () => {});"),
    off("it['skip']('saves', () => {});"),
    off("it.skip.each([1])('saves', () => {});"),
    off("it.skipIf(slow)('saves', () => {});"),
    off("it.fails('saves', () => {});"),
    off("xit('saves', () => {});"),
    off("it('saves', { skip: true }, () => {});"),
    off("it('saves', ({ skip }) => { stop(); });"),
    off("it('saves', (ctx) => { ctx.skip(); });"),
  ],
});
