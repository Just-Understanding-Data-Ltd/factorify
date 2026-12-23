import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./validated-input.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const domain = resolve(root, "packages/domains/notes/src/service.ts");
const app = resolve(root, "apps/cli/src/factorify-cli.ts");

new RuleTester({ cwd: root }).run("validated-input", rule, {
  valid: [
    { filename: domain, code: "type Payload = { id: string };" },
    { filename: app, code: "const decode = Schema.decodeSync(Schema.fromJsonString(Input)); decode(text);" },
    { filename: domain, code: "const status = 'unknown';" },
    { filename: domain, code: "import { Any } from './Schema'; const input = Any;" },
  ],
  invalid: [
    { filename: domain, code: "type Payload = Record<string, unknown>;" },
    { filename: app, code: "function decode(raw: unknown) { return Schema.decodeUnknownSync(Input)(raw); }" },
    { filename: app, code: "const payload = value as unknown as Payload;" },
    { filename: resolve(root, "apps/workbench/src/page.test.ts"), code: "let result: unknown;" },
    { filename: domain, code: "const input = Schema.Unknown;" },
    { filename: domain, code: "const input = Schema.Any;" },
    { filename: domain, code: "import { Schema as S } from 'effect'; const input = S['Unknown'];" },
    { filename: domain, code: "import * as S from 'effect/Schema'; const input = S.Any;" },
    { filename: domain, code: "import * as E from 'effect'; const input = E.Schema.Unknown;" },
    { filename: domain, code: "import { Unknown as Raw } from 'effect/Schema'; const input = Raw;" },
    { filename: domain, code: "import { Any as Wild } from 'effect/Schema'; const input = Wild;" },
  ].map((example) => ({ ...example, errors: 1 })),
});
