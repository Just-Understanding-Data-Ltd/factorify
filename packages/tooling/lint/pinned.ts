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
  "typescript/no-implied-eval",
] as const;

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
  ["factorify/no-raw-sql", 7],
  // `step` and `workflow`: whether a schema is given decides the type of the answer.
  ["factorify/no-overloads", 2],
  // `isWorkflow` finds the SDK's brand, which only `workflow` can put there. `isAnswered` checks an agent's
  // answer against its schema: whether one is given decides the type, which TypeScript cannot follow.
  ["factorify/no-type-predicate", 2],
]);

/** Effect's diagnostics that are about version 3, or about style. */
export const OFF_EFFECT_DIAGNOSTICS = [
  "nonObjectEffectServiceType",
  "schemaSyncInEffect",
  "scopeInLayerEffect",
  "missingEffectServiceDependency",
  "schemaUnionOfLiterals",
] as const;

/** How many of Effect's diagnostics are errors. */
export const EFFECT_ERRORS = 41;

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

/** The commands behind `pnpm type-check`, `pnpm lint` and `pnpm test`. */
export const SCRIPTS = {
  "type-check": "tsc --noEmit",
  lint: "pnpm lint:oxlint && pnpm lint:project && pnpm lint:effect",
  "lint:oxlint": "oxlint apps packages verticals/example vitest.config.ts --deny-warnings",
  "lint:project": "tsx packages/tooling/lint/check-project.ts",
  "lint:effect":
    "node --max-old-space-size=4096 ./node_modules/@effect/language-service/cli.js diagnostics --project tsconfig.json --format text --severity error,warning --strict",
  test: "vitest run",
  check: "pnpm type-check && pnpm lint && pnpm test && pnpm build",
} as const;
