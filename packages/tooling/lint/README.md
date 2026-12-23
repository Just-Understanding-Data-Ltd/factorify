# Lint tooling

`pnpm lint` runs three things: Oxlint with the rules here, checks that need the whole project, and Effect's own diagnostics.

```sh
pnpm lint:oxlint    # the rules, on one file at a time
pnpm lint:project   # tables, package cycles, secrets, written rules, links, suppressed checks and loosened settings
pnpm lint:effect    # Effect's diagnostics, on the Go compiler
pnpm exec vitest run --project lint
```

## Rules

`.oxlintrc.json` loads `plugin.mjs`. All of these are errors.

| Rule | Keeps true |
| --- | --- |
| `factorify/import-boundaries` | Apps and the worker use the application layer, which uses domains, which use the packages beneath them. The rule lists what each of those may import. The worker has no database. Packages are used through their public entries. Browser code stays off the server |
| `factorify/feature-boundaries` | In the workbench, imports go from the app to features to components and `lib`, and a feature uses only the `queries.ts` of another. In the application layer, features do not import each other. Tests may |
| `factorify/workspace-escape` | A relative import stays within its package |
| `factorify/domain-schema` | Tables are declared in their domain's `schema.ts`, with a literal name |
| `factorify/domain-layout` | No speculative ports, repositories or controllers folders inside a domain |
| `factorify/no-raw-sql` | No SQLite driver or hand-written SQL outside domains |
| `factorify/no-raw-db-outside-domains` | No Drizzle queries outside domains |
| `factorify/effect-core` | Domains and the application layer don't throw, use `async`, make Promises or run Effects |
| `factorify/validated-input` | No `unknown`, `Schema.Unknown` or `Schema.Any` |
| `factorify/effect-platform-io` | The CLI uses Effect's file system and the worker's `runProcess`, not Node's own |
| `factorify/effect-ui` | The workbench has no React, calls the API through its one client, and disables a `Button` through its `props` |
| `factorify/datatable-url-state` | Table sorting, filters and pages live in the URL |
| `factorify/no-hidden-any` | No library call that answers `any` or believes a type argument: `JSON.parse`, `.json()`, `Reflect.*`, `Object.assign`, `new Proxy`, `sql<T>`, bare `vi.fn()` |
| `factorify/no-generic-services` | No service is made inside something with type parameters: Effect finds it by its key alone, whatever its type |
| `factorify/no-type-predicate` | No written `x is T` or `asserts`, which TypeScript believes whatever the body does |
| `factorify/no-overloads` | No overloads, which TypeScript compares only loosely with the body |
| `factorify/no-invented-types` | No `declare`, namespaces, `!` after a name, or type parameter that only the answer mentions |
| `factorify/no-jsdoc-casts` | The same for types written in the comments of a `.mjs` file |
| `factorify/no-skipped-tests` | No test that is skipped, runs alone or is meant to fail |
| `factorify/max-file-lines` | 800 lines of code in a module, 2,000 in a test or an app's entry |
| `typescript/method-signature-style` | A type says `save: (note: Note) => void`, not `save(note: Note): void`, whose parameters TypeScript checks less strictly |
| `typescript/*` | No `any`, type assertions (except `as const`) or `!`, and with type information (`oxlint-tsgolint`) no use of a value whose type is a hidden `any` |

Three rules list exceptions in `.oxlintrc.json`. `pinned.ts` holds how many each may have, and `exceptions.test.ts` fails when one is no longer needed. The same goes for the parts of Effect that may still change: `tsconfig.json` lists the ones we use, and any other is an error.

A rule that looks for a name of Effect asks `effectNames` in `context.mjs`, which knows it however the file imports it.

Each rule has a test beside it, and `plugin.test.ts` runs the real Oxlint with the real configuration over a small fixture repository. `browser-entries.test.ts` follows the imports of everything a browser may load, and fails when one leads to Node, the database or a use case. Oxlint's JavaScript plugins are still an alpha feature, so its version is pinned.

## Project checks

`check-project.ts` checks that each table is declared once and has a row builder for tests, that packages don't depend on each other in a circle, and that no account ids or live secrets are written in the source. Every rule in `docs/tx/design/*.yml` names a test, which names the rule with `// @spec INV-...`. No such comment may name a rule that does not exist. A link in a document leads to a file and a heading that are there.

It also checks what Oxlint can't check about itself (`loopholes.ts`). Oxlint obeys a disable comment even in a file where a rule forbids it, so comments that hide an error are looked for in the raw text of every file git knows. There are no `.d.ts` files, no lint or TypeScript configuration beside the root's and the workbench's, and no code that either checker passes over: Oxlint is asked which files it reads. `.oxlintrc.json`, `tsconfig.json` and the scripts that run the checks are at least as strict as `pinned.ts` says, and CI runs each part of `pnpm check`. Test fixtures that need such a comment join it from parts.
