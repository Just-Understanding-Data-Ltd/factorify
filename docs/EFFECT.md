# Writing Effect here

## Failures

An expected failure is a typed error, made with `Schema.TaggedError` and yielded directly: `yield* new RunNotFound({ id })`. Domains and the application layer don't throw, don't use `async` functions and don't make Promises. A vendor library that throws or rejects is wrapped once, where it is called, with `Effect.try` or `Effect.tryPromise`, and its failure becomes one of ours.

What the control plane answers with a status is always a `ControlPlaneError`, in a domain too, so no layer translates it: `yield* refuse("not_found", message)`. `@factorify/runtime` has it, with `attempt` for database work and `inTransaction`, which fails with a refusal that its body returns.

Effects run in apps, at the edge of the process: an HTTP handler, a CLI command, the worker's loop. Never inside another Effect.

## Services

A domain service is a function that takes what it needs and returns its methods, for example `makeArms(db)`. The control plane builds them all once, in `packages/application/src/deps.ts`. Rules that only calculate stay ordinary functions.

Use a `Context.Service` where code deep inside needs something only its caller can know, as a workflow's steps need the run under way (`packages/sdk/src/runtime.ts`). Where there are several real implementations, pass them in as values of one interface, like the media providers (`packages/media/core/src/provider.ts`).

## Data from outside

Decode it where it arrives, from text straight into a schema: `Schema.decodeEffect(Schema.fromJsonString(Input))`. After that the type is known, so `unknown`, `any` and type assertions are never needed.

## No way round the type checker

An error is solved, not hidden. `pnpm lint` refuses each way of making TypeScript believe something nobody checked:

| Not this | This |
| --- | --- |
| A comment that turns off a lint rule, a type error or an Effect diagnostic | Fix the error. To test that a type refuses something, use vitest's `expectTypeOf`, which fails when the type becomes too loose |
| `response.json()`, `JSON.parse(text)` | `Schema.decodeEffect(Schema.fromJsonString(TheSchema))(text)`, on `response.text()` |
| `Reflect.get`, `Object.assign`, `Object.create`, `new Proxy` | Read or set the property itself, or build a new object with spread |
| `(x): x is Note => ...` | `(x) => x !== undefined` when TypeScript can infer the guard, `Schema.is(Note)` when it can't |
| `Array.isArray` on a union with a readonly array | `typeof x === "string"` for the other case, or `Schema.is(Schema.Array(...))` |
| `get<T>(sql: string): T` | Take a schema of `T`, and decode with it: `get(NoteRow, sql)` |
| `sql<number>`, `.$type<T>()`, `querySelector<T>()` | `.mapWith(Number)`, a column's `enum`, `instanceof` |
| `save(note: Note): void` in a type | `save: (note: Note) => void`. TypeScript lets the other form be implemented by a function that accepts less |
| Overloads | One signature. A union of argument lists covers optional leading arguments |
| `let note!: Note`, `declare`, a `.d.ts` file, a namespace | A real value, or a type that includes `undefined`. Import what a library exports |
| `vi.fn()` | `vi.fn<() => void>()`, or the implementation |
| `toMatchObject({ id: expect.any(String) })`, whose matcher is an `any` | Check that field on its own: `expect(note.id).toMatch(/^n_/)` |
| `it.skip`, `.only`, `.todo` | Fix the test, or delete it |

`rows[0]` may be `undefined`, and TypeScript says so.

A few exceptions are left, where the language can't say what is true: they are listed in `.oxlintrc.json`, and [pinned.ts](../packages/tooling/lint/pinned.ts) holds how many there may be and how strict every setting is. The lists only shrink. Adding to one, or loosening a setting, is a person's decision.

## Rows

Rows come out of Drizzle already typed. Their schemas are derived with `drizzle-orm/effect-schema`, not written again by hand.

## Tests

Use a real SQLite database, in memory or in a temporary folder, and the real services. Replace only what is outside the process: a provider's API, a CLI, the clock. `rowBuilder(table)` from `@factorify/testing` fills the columns a test doesn't care about, and each domain exports one for every table it owns from `/testing` (`pnpm lint:project` asks for it). Use it rather than an `INSERT` of your own: a new required column is then filled in at one place.

## Checks

| Command | What it runs |
| --- | --- |
| `pnpm type-check` | `tsc --noEmit`, with `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess` and `verbatimModuleSyntax`. This is TypeScript 7, the compiler written in Go, with Effect's diagnostics built in |
| `pnpm lint:oxlint` | Oxlint with its type-aware rules and ours. A warning fails it |
| `pnpm lint:project` | Rules about the repository as a whole, such as package cycles, who owns a table, and whether every table has a row builder |
| `pnpm lint:effect` | Effect's diagnostics alone. The type check has them too, unless `tsc` is not the one that `pnpm install` puts there |

`pnpm lint` runs the last three. The root `tsconfig.json` lists the Effect diagnostics, each an error. `packages/tooling/lint/effect-diagnostics.test.ts` checks that the installed package knows each of them for Effect 4, and that an editor shows what the command does.

`pnpm install` replaces the workspace's `tsc` with the build from `@effect/tsgo` that adds these diagnostics (the `prepare` script). Each release of `@effect/tsgo` knows certain versions of TypeScript, so raise the two together. A script that reads TypeScript code uses `typescript/sync` and `typescript/ast`: `import ts from "typescript"` only holds the version number now.

To see the diagnostics in an editor, let it use the workspace's TypeScript. `.vscode/settings.json` does that for VS Code, with the TypeScript 7 extension (`TypeScriptTeam.native-preview`) installed.

No code suppresses a diagnostic, tests included. A test that needs one to appear writes its program to a temporary folder and runs the checker on it, as `effect-diagnostics.test.ts` does.
