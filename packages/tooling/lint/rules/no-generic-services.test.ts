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
    // The method's own type parameter, whatever the one around it is called.
    'import { Context } from "effect"; const notes = <A>(a: A) => { class Notes extends Context.Service<Notes, { get: <A>(a: A) => A }>()("Notes") {} return { a, Notes }; };',
    'import { Service } from "./mine"; const box = <A>() => Service<Box<A>>("Box");',
    'import { Context } from "effect"; class Box<A> extends Base<A> { value?: A; notes = Context.Service<Notes>("Notes"); }',
  ].map((code) => ({ filename, code })),
  // Each of these compiles.
  invalid: [
    'import { Context } from "effect"; const box = <A>() => { class Box extends Context.Service<Box, { readonly get: A }>()("Box") {} return Box; };',
    'import { Context } from "effect"; const box = <A>() => Context.Service<Box<A>>("Box");',
    'import { Context as C } from "effect"; function box<A>() { return C.Service<Box<A>>("Box"); }',
    'import * as Context from "effect/Context"; const box = <A>() => Context.Service<Box<A>>("Box");',
    'import * as E from "effect"; const box = <A>() => E.Context.Service<Box<A>>("Box");',
    'import { Context } from "./effects"; const box = <A>() => Context.Service<Box<A>>("Box");',
    'import { Service } from "effect/Context"; class Boxes { of<A>() { return Service<Box<A>>("Box"); } }',
    'import { Context } from "effect"; const setting = <A>(first: A) => Context.Reference<A>("Setting", { defaultValue: () => first });',
  ].map((code) => ({ filename, code, errors: [{ messageId: "generic" }] })),
});
