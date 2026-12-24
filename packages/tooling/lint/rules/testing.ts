import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";

RuleTester.describe = describe;
RuleTester.it = it;

export const root = process.cwd();
export const tester = new RuleTester({ cwd: root });
