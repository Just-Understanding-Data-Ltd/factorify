import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-generic-services.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "packages/domains/notes/src/service.ts");

new RuleTester({ cwd: root }).run("no-generic-services", rule, {
  valid: [
    'import { Context } from "effect"; class Notes extends Context.Service<Notes, { a: 1 }>()("Notes") {}',
    'import { Context } from "effect"; class Notes extends Context.Service<Notes, { get: <A>(a: A) => A }>()("Notes") {}',
    'import { Context, Effect } from "effect"; class Notes extends Context.Service<Notes, { a: 1 }>()("Notes") {} const read = <A>(of: (notes: { a: 1 }) => A) => Effect.map(Notes, of);',
    'import { Context } from "effect"; const notes = (key: string) => Context.Service<Notes>(key);',
    'import { Service } from "./mine"; const box = <A>() => Service<Box<A>>("Box");',
  ].map((code) => ({ filename, code })),
  // Each of these compiles. effect-diagnostics.test.ts shows what comes of it.
  invalid: [
    'import { Context } from "effect"; const box = <A>() => { class Box extends Context.Service<Box, { readonly get: A }>()("Box") {} return Box; };',
    'import { Context } from "effect"; const box = <A>() => Context.Service<Box<A>>("Box");',
    'import { Context as C } from "effect"; function box<A>() { return C.Service<Box<A>>("Box"); }',
    'import * as Context from "effect/Context"; const box = <A>() => Context.Service<Box<A>>("Box");',
    'import * as E from "effect"; const box = <A>() => E.Context.Service<Box<A>>("Box");',
    'import { Context } from "./effects"; const box = <A>() => Context.Service<Box<A>>("Box");',
    'import { Service } from "effect/Context"; class Boxes { of<A>() { return Service<Box<A>>("Box"); } }',
    'import { Context } from "effect"; class Boxes<A> { readonly box = Context.Service<Box<A>>("Box"); }',
    // Its type depends on A as well, although nothing in it names A.
    'import { Context } from "effect"; const setting = <A>(first: A) => Context.Reference("Setting", { defaultValue: () => first });',
    'import { Context } from "effect"; const box = <A>() => { interface Box { readonly get: () => A } return Context.Service<Box>("Box"); };',
  ].map((code) => ({ filename, code, errors: [{ messageId: "generic" }] })),
});
