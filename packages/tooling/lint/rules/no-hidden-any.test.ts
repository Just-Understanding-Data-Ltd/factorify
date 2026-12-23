import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-hidden-any.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "packages/domains/notes/src/service.ts");
const valid = (code: string) => ({ filename, code });
const invalid = (code: string, message: string | RegExp, errors = 1) => ({ filename, code, errors: Array.from({ length: errors }, () => ({ message })) });
const decode = /Schema\.decodeEffect\(Schema\.fromJsonString\(TheSchema\)\)\(text\)/;

new RuleTester({ cwd: root }).run("no-hidden-any", rule, {
  valid: [
    valid("const read = Schema.decodeEffect(Schema.fromJsonString(Note))(await response.text());"),
    // On its own line nothing takes the value.
    valid("const check = () => { JSON.parse(text); };"),
    valid("const text = JSON.stringify(value); const parse = Date.parse(text); const url = URL.parse(text);"),
    valid("const json = c.json({ ok: true }); const entries = Object.entries(value); const assign = tasks.assign(a, b);"),
    valid("const stop = vi.fn<() => void>(); const add = vi.fn((a: number) => a + 1);"),
    valid("const count = sql`count(*)`.mapWith(Number); const element = root.querySelector('a');"),
    valid("import { pipe } from 'effect/Function'; import { cast } from './films'; cast(film);"),
    valid("const page = import('./page'); const plugin = import(path).then(asModule);"),
    valid("class Reflect2 { get() { return 1; } } const r = new Reflect2().get();"),
  ],
  invalid: [
    invalid("const note: Note = await response.json();", decode),
    invalid("const body = request.json().then(save);", decode),
    invalid("const body = response?.json();", decode),
    invalid("const note = JSON.parse(text);", decode),
    invalid("const notes = texts.map(JSON.parse);", decode),
    invalid("const note = JSON['parse'](text);", decode),
    invalid("const note = globalThis.JSON.parse(text);", decode),
    invalid("const { parse } = JSON;", /by their full name/),
    invalid("const made = Object.assign(add, { success });", /spread/),
    invalid("const bare = Object.create(null);", /a Map/),
    invalid("Object.defineProperty(run, 'name', { value });", /directly/),
    invalid("const value = Reflect.get(target, key);", /Read the property directly/),
    invalid("const orm = new Proxy(db, handlers);", /real object/),
    invalid("const stop = vi.fn();", /vi\.fn<\(\) => void>\(\)/),
    invalid("const total = sql<number>`sum(cost)`;", /mapWith/),
    invalid("const kind = text('kind').$type<Kind>();", /enum/),
    invalid("const input = root.querySelector<HTMLInputElement>('input');", /instanceof/),
    invalid("const real = await vi.importActual<typeof import('./a')>('./a');", /Import the module/),
    invalid("const load = () => import(path);", /decodeUnknownPromise/),
    invalid("import { cast } from 'effect/Function'; export const as = 1;", /without checking/),
    invalid("import { Function as F } from 'effect'; const note = F.cast(row);", /without checking/),
    invalid("import * as Fn from 'effect/Function'; const note = Fn.hole();", /without checking/),
    invalid("import * as E from 'effect'; const note: Note = E.hole();", /without checking/),
  ],
});
