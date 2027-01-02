/**
 * How strict the checks are. `pnpm lint:project` compares the configuration files with this, so loosening
 * one takes a change here as well, which a person reviews. Every list of exceptions may only get shorter.
 */

/** Oxlint's own rules that must stay on, beside every rule of plugin.mjs. */
export const LINT_RULES = [
  "typescript/consistent-type-assertions",
  "typescript/no-non-null-assertion",
  "typescript/no-explicit-any",
  "typescript/method-signature-style",
  "typescript/no-unsafe-argument",
  "typescript/no-unsafe-assignment",
  "typescript/no-unsafe-call",
  "typescript/no-unsafe-member-access",
  "typescript/no-unsafe-return",
  "typescript/no-unsafe-declaration-merging",
  "typescript/no-unsafe-function-type",
  "typescript/no-wrapper-object-types",
  "typescript/no-empty-object-type",
  "typescript/no-require-imports",
  "typescript/triple-slash-reference",
  "eslint/no-eval",
  "eslint/no-new-func",
  "eslint/no-param-reassign",
  "eslint/max-depth",
  "eslint/max-params",
  "typescript/no-implied-eval",
] as const;

/** Rules whose exact strict option tuple is pinned (loosening the threshold fails lint:project). */
export const PINNED_RULE_OPTIONS: ReadonlyMap<string, string> = new Map([
  ["typescript/consistent-type-assertions", JSON.stringify(["error", { assertionStyle: "never" }])],
  ["eslint/max-depth", JSON.stringify(["error", 4])],
  ["eslint/max-params", JSON.stringify(["error", 5])],
]);

/**
 * Rules that come with type-aware linting and are off. They are about how a value prints, sorts or copies,
 * not about its type.
 */
export const OFF_LINT_RULES = [
  "typescript/no-base-to-string",
  "typescript/no-misused-spread",
  "typescript/require-array-sort-compare",
  "typescript/restrict-template-expressions",
] as const;

/** The most exceptions a rule may list in .oxlintrc.json. exceptions.test.ts checks that each is still needed. */
export const EXCEPTIONS: ReadonlyMap<string, number> = new Map([
  // Hand-written SQL from before Drizzle.
  ["factorify/no-raw-sql", 2],
  // `step` and `workflow`: whether a schema is given decides the type of the answer.
  ["factorify/no-overloads", 2],
  // `isWorkflow` finds the SDK's brand, which only `workflow` can put there. `isAnswered` checks an agent's
  // answer against its schema: whether one is given decides the type, which TypeScript cannot follow.
  ["factorify/no-type-predicate", 2],
]);

/** Effect's diagnostics, each an error. effect-diagnostics.test.ts checks that tsconfig.json has the same ones. */
export const EFFECT_ERRORS = [
  "anyUnknownInErrorContext",
  "classSelfMismatch",
  "deterministicKeys",
  "duplicatePackage",
  "effectFnImplicitAny",
  "extendsNativeError",
  "floatingEffect",
  "globalConsoleInEffect",
  "instanceOfSchema",
  "missingEffectContext",
  "missingEffectError",
  "missingLayerContext",
  "missingReturnYieldStar",
  "missingStarInYieldEffectGen",
  "nestedEffectGenYield",
  "outdatedApi",
  "overriddenSchemaConstructor",
  "redundantSchemaTagIdentifier",
  "schemaStructWithTag",
  "schemaSyncInEffect",
  "strictEffectProvide",
  "unnecessaryFailYieldableError",
  "catchUnfailableEffect",
  "effectFnIife",
  "effectGenUsesAdapter",
  "effectInFailure",
  "effectInVoidSuccess",
  "globalErrorInEffectCatch",
  "globalErrorInEffectFailure",
  "layerMergeAllWithDependencies",
  "lazyPromiseInEffectSync",
  "leakingRequirements",
  "multipleEffectProvide",
  "returnEffectInGen",
  "runEffectInsideEffect",
  "tryCatchInEffectGen",
  "unknownInEffectCatch",
  "unsafeEffectTypeAssertion",
  "serviceNotAsClass",
  "experimentalApiUsage",
  "floatingEffectInVitest",
  "obsoleteMatchImport",
  "obsoleteSchemaImport",
  "promiseInEffectSuccess",
  "schemaClassObjectLiteral",
  "schemaLiteralNonFinite",
  "schemaOpaqueInstanceMember",
  "unstableApiUsage",
] as const;

/**
 * The parts of Effect we use although their own authors say they may still change. An upgrade of Effect
 * can break them without a new major version. Anything outside these lists is an error.
 */
export const ALLOWED_EFFECT_APIS = {
  allowedExperimentalApis: ["effect/Effect#withSupervisor", "effect/FiberDiagnostics", "effect/Supervisor", "effect/ui"],
  allowedUnstableApis: [
    "@effect/platform-node/NodeFileSystem",
    "@effect/platform-node/NodeHttpServer",
    "@effect/vitest#it",
    "effect/ByteSize",
    "effect/FileSystem",
    "effect/ai",
    "effect/http",
    "effect/reactivity/AsyncResult",
    "effect/workflow",
  ],
} as const;

/** What tsconfig.json must say. `skipLibCheck` stays on: Drizzle's own declarations do not compile. */
export const COMPILER_OPTIONS = {
  allowJs: true,
  checkJs: true,
  exactOptionalPropertyTypes: true,
  // Without it a file that imports nothing adds its types to every other file.
  moduleDetection: "force",
  // Without it `rows[0]` claims to be there in an empty list.
  noUncheckedIndexedAccess: true,
  strict: true,
  verbatimModuleSyntax: true,
} as const;

/** The commands behind `pnpm type-check`, `pnpm lint` and `pnpm test`, and what gives `tsc` Effect's diagnostics. */
export const SCRIPTS = {
  prepare: "effect-tsgo patch --typescript --no-oxlint",
  "type-check": "tsc --noEmit",
  lint: "pnpm lint:oxlint && pnpm lint:project && pnpm lint:effect",
  "lint:oxlint": "oxlint apps packages verticals/example vitest.config.ts --deny-warnings",
  "lint:project": "tsx packages/tooling/lint/check-project.ts",
  "lint:effect": "effect-tsgo diagnostics --project tsconfig.json --format text --severity error,warning --strict",
  test: "vitest run",
  check: "pnpm type-check && pnpm lint && pnpm test && pnpm build",
} as const;
