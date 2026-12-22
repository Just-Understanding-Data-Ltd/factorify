# Writing Effect here

## Failures

An expected failure is a typed error, made with `Schema.TaggedError` and yielded directly: `yield* new RunNotFound({ id })`. Domains and the application layer don't throw, don't use `async` functions and don't make Promises. A vendor library that throws or rejects is wrapped once, where it is called, with `Effect.try` or `Effect.tryPromise`, and its failure becomes one of ours.

Effects run in apps, at the edge of the process: an HTTP handler, a CLI command, the worker's loop. Never inside another Effect.

## Services

A domain service is a function that takes what it needs and returns its methods, for example `makeQueueAndon(...)`. The control plane builds them all once, in `deps.ts`. Rules that only calculate stay ordinary functions.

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

Use a real SQLite database, in memory or in a temporary folder, and the real services. Replace only what is outside the process: a provider's API, a CLI, the clock. `rowBuilder(table)` from `@tx-agent-kit/testing` fills the columns a test doesn't care about, and each domain exports its own from `/testing`.

## Strict TypeScript and Effect 4 editor/CI diagnostics

Root `tsconfig.json` enables `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess` and `verbatimModuleSyntax`, and loads pinned `@effect/language-service` for the entire workspace. Select the workspace TypeScript version in your editor. `.vscode/settings.json` configures the SDK location and prompt for both older and newer VS Code settings names. Other tsserver-based editors must load the workspace TypeScript plugins.

`pnpm lint` runs Oxlint with its type-aware rules (`--deny-warnings`), project invariants (`pnpm lint:project`), and the official Effect diagnostics CLI (`pnpm lint:effect`). `pnpm lint:effect` fails on any error or warning. Plain `pnpm type-check` runs `tsc --noEmit` separately. The full-workspace diagnostics process uses a 4 GiB heap allowance. No compiler patch or prepare hook modifies TypeScript or the shared pnpm store.

The policy promotes Effect v4 correctness and anti-pattern diagnostics to `"error"`:
- Core correctness: `floatingEffect`, `missingEffectContext`, `missingEffectError`, `missingLayerContext`, `missingReturnYieldStar`, `missingStarInYieldEffectGen`, `leakingRequirements`, `anyUnknownInErrorContext`, `effectFnImplicitAny`, `classSelfMismatch`, `duplicatePackage`, `outdatedApi`, `outdatedEffectCodegen`, `overriddenSchemaConstructor`, `unsupportedServiceAccessors`.
- Anti-patterns and v4 safety: `catchUnfailableEffect`, `deterministicKeys`, `effectFnIife`, `effectGenUsesAdapter`, `effectInFailure`, `effectInVoidSuccess`, `extendsNativeError`, `globalConsoleInEffect`, `globalErrorInEffectCatch`, `globalErrorInEffectFailure`, `instanceOfSchema`, `layerMergeAllWithDependencies`, `lazyPromiseInEffectSync`, `multipleEffectProvide`, `nestedEffectGenYield`, `redundantSchemaTagIdentifier`, `returnEffectInGen`, `runEffectInsideEffect`, `schemaStructWithTag`, `serviceNotAsClass`, `strictEffectProvide`, `tryCatchInEffectGen`, `unknownInEffectCatch`, `unnecessaryFailYieldableError`, `unsafeEffectTypeAssertion`.
- V3-only diagnostics (`nonObjectEffectServiceType`, `schemaSyncInEffect`, `scopeInLayerEffect`, `missingEffectServiceDependency`, `schemaUnionOfLiterals`) stay `"off"`.

A regression in `packages/tooling/lint/effect-diagnostics.test.ts` checks enabled diagnostic names against the installed package's v4 support table, verifies CLI failure/pass behavior, and verifies tsserver parity.

No code suppresses a diagnostic, tests included. A test that needs one to appear writes its program to a temporary folder and runs the checker on it, as `effect-diagnostics.test.ts` does.

Upstream reference: [Effect language-service configuration and diagnostic support](https://github.com/Effect-TS/language-service).
