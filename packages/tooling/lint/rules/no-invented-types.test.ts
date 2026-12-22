import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./no-invented-types.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const filename = resolve(root, "packages/domains/notes/src/service.ts");
const declared = [{ messageId: "declare" }];

new RuleTester({ cwd: root }).run("no-invented-types", rule, {
  valid: [
    { filename, code: "let note: Note | undefined; class Store { notes: Array<Note> = []; }" },
    { filename, code: "const first = <A>(items: ReadonlyArray<A>): A | undefined => items[0];" },
    { filename, code: "const read = <A, I>(schema: Schema.Codec<A, I>): Effect.Effect<A> => decode(schema);" },
    // The function in the answer is given the value that decides A.
    { filename, code: "const tap = (log: Log): (<A>(value: A) => A) => (value) => value;" },
    { filename, code: "const named = <S extends Schema.Top>(schema: S): S['Type'] => of(schema);" },
  ],
  invalid: [
    { filename, code: "declare const VERSION: string;", errors: declared },
    { filename, code: "declare function read(path: string): Note;", errors: declared },
    { filename, code: "declare class Store { notes: number }", errors: declared },
    { filename, code: "class Store { declare notes: Array<Note>; }", errors: declared },
    { filename, code: "declare global { interface Window { notes: number } }", errors: [{ messageId: "module" }] },
    { filename, code: "declare module 'effect' { interface Effect { notes: number } }", errors: [{ messageId: "module" }] },
    { filename, code: "namespace Notes { export const a = 1; }", errors: [{ messageId: "module" }] },
    { filename, code: "class Store { notes!: Array<Note>; }", errors: [{ messageId: "definite" }] },
    { filename, code: "let note!: Note;", errors: [{ messageId: "definite" }] },
    { filename, code: "const get = <T>(sql: string): T => run(sql);", errors: [{ messageId: "answerOnly" }] },
    { filename, code: "const get = <T>(sql: string): ((id: string) => T) => run(sql);", errors: [{ messageId: "answerOnly" }] },
    { filename, code: "interface Db { get<T>(sql: string): T | undefined; readonly all: <T>(sql: string) => ReadonlyArray<T>; }", errors: 2 },
  ],
});
