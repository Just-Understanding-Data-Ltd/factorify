import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-generic-services.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "packages/domains/notes/src/service.ts");
const errors = [{ messageId: "generic" }];

new RuleTester({ cwd: root }).run("no-generic-services", rule, {
  valid: [
    { filename, code: 'import { Context } from "effect"; class Notes extends Context.Service<Notes, { a: 1 }>()("Notes") {}' },
    { filename, code: 'import { Context } from "effect"; class Notes extends Context.Service<Notes, { get: <A>(a: A) => A }>()("Notes") {}' },
    { filename, code: 'import { Context } from "./mine"; class Box<A> extends Context.Service<Box<A>, A>()("Box") {}' },
    { filename, code: "class Box<A> extends Base<A> { value?: A }" },
    { filename, code: "class Box<A> { value?: A }" },
  ],
  invalid: [
    { filename, code: 'import { Context } from "effect"; export class Box<A> extends Context.Service<Box<A>, { get: A }>()("Box") {}', errors },
    { filename, code: 'import { Context as C } from "effect"; class Box<A> extends C.Service<Box<A>, { get: A }>()("Box") {}', errors },
    { filename, code: 'import * as Context from "effect/Context"; class Box<A> extends Context.Service<Box<A>, { get: A }>()("Box") {}', errors },
    { filename, code: 'import { Service } from "effect/Context"; class Box<A> extends Service<Box<A>, { get: A }>()("Box") {}', errors },
    { filename, code: 'import { Context } from "effect"; const make = () => class Box<A> extends Context.Service<Box<A>, { get: A }>()("Box") {};', errors },
  ],
});
