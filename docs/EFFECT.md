# Writing Effect here

## Failures

An expected failure is a typed error, made with `Schema.TaggedError` and yielded directly: `yield* new RunNotFound({ id })`. Domains and the application layer don't throw, don't use `async` functions and don't make Promises. A vendor library that throws or rejects is wrapped once, where it is called, with `Effect.try` or `Effect.tryPromise`, and its failure becomes one of ours.

Effects run in apps, at the edge of the process: an HTTP handler, a CLI command, the worker's loop. Never inside another Effect.

## Services

A domain service is a function that takes what it needs and returns its methods, for example `makeQueueAndon(...)`. The control plane builds them all once, in `deps.ts`. Rules that only calculate stay ordinary functions.

Use a `Context.Service` where code deep inside needs something only its caller can know, as a workflow's steps need the run under way (`packages/sdk/src/runtime.ts`). Where there are several real implementations, pass them in as values of one interface, like the media providers (`packages/media/core/src/provider.ts`).

## Data from outside

Decode it where it arrives, from text straight into a schema: `Schema.decodeEffect(Schema.fromJsonString(Input))`. After that the type is known, so `unknown`, `any` and type assertions are never needed.

Rows come out of Drizzle already typed. Their schemas are derived with `drizzle-orm/effect-schema`, not written again by hand.

## Tests

Use a real SQLite database, in memory or in a temporary folder, and the real services. Replace only what is outside the process: a provider's API, a CLI, the clock. `rowBuilder(table)` from `@tx-agent-kit/testing` fills the columns a test doesn't care about, and each domain exports its own from `/testing`.

## Strict TypeScript and Effect 4 editor/CI diagnostics

Root `tsconfig.json` enables `strict`, `exactOptionalPropertyTypes`, and `verbatimModuleSyntax`, and loads pinned `@effect/language-service` for the entire workspace. Select the workspace TypeScript version in your editor. `.vscode/settings.json` configures the SDK location and prompt for both older and newer VS Code settings names. Other tsserver-based editors must load the workspace TypeScript plugins.

`pnpm lint` runs Oxlint (`--deny-warnings`), project invariants (`pnpm lint:project`), and the official Effect diagnostics CLI (`pnpm lint:effect`). `pnpm lint:effect` fails on any error or warning. Plain `pnpm type-check` runs `tsc --noEmit` separately. The full-workspace diagnostics process uses a 4 GiB heap allowance. No compiler patch or prepare hook modifies TypeScript or the shared pnpm store.

The policy promotes Effect v4 correctness and anti-pattern diagnostics to `"error"`:
- Core correctness: `floatingEffect`, `missingEffectContext`, `missingEffectError`, `missingLayerContext`, `missingReturnYieldStar`, `missingStarInYieldEffectGen`, `leakingRequirements`, `anyUnknownInErrorContext`, `effectFnImplicitAny`, `classSelfMismatch`, `duplicatePackage`, `outdatedApi`, `outdatedEffectCodegen`, `overriddenSchemaConstructor`, `unsupportedServiceAccessors`.
- Anti-patterns and v4 safety: `catchUnfailableEffect`, `deterministicKeys`, `effectFnIife`, `effectGenUsesAdapter`, `effectInFailure`, `effectInVoidSuccess`, `extendsNativeError`, `globalConsoleInEffect`, `globalErrorInEffectCatch`, `globalErrorInEffectFailure`, `instanceOfSchema`, `layerMergeAllWithDependencies`, `lazyPromiseInEffectSync`, `multipleEffectProvide`, `nestedEffectGenYield`, `redundantSchemaTagIdentifier`, `returnEffectInGen`, `runEffectInsideEffect`, `schemaStructWithTag`, `serviceNotAsClass`, `strictEffectProvide`, `tryCatchInEffectGen`, `unknownInEffectCatch`, `unnecessaryFailYieldableError`, `unsafeEffectTypeAssertion`.
- V3-only diagnostics (`nonObjectEffectServiceType`, `schemaSyncInEffect`, `scopeInLayerEffect`, `missingEffectServiceDependency`, `schemaUnionOfLiterals`) stay `"off"`.

A regression in `packages/tooling/lint/effect-diagnostics.test.ts` checks enabled diagnostic names against the installed package's v4 support table, verifies CLI failure/pass behavior, and verifies tsserver parity.

Intentional negative type fixtures can name the exact diagnostic they provoke using `@effect-diagnostics-next-line`. Unused directives are errors. Production code must fix its diagnostics rather than suppress them.

Upstream reference: [Effect language-service configuration and diagnostic support](https://github.com/Effect-TS/language-service).
