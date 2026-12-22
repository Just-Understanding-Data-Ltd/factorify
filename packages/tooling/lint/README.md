# Lint tooling

`pnpm lint` runs three things: Oxlint with the rules here, checks that need the whole project, and Effect's own diagnostics.

```sh
pnpm lint:oxlint    # the rules, on one file at a time
pnpm lint:project   # tables, package cycles and secrets
pnpm lint:effect    # Effect's language-service diagnostics
pnpm exec vitest run --project lint
```

## Rules

`.oxlintrc.json` loads `plugin.mjs`. All of these are errors.

| Rule | Keeps true |
| --- | --- |
| `agent-kit/import-boundaries` | Apps and the worker use the application layer, which uses domains. The worker has no database. Packages are used through their public entries. Browser code stays off the server |
| `agent-kit/workspace-escape` | No relative import reaches into another package |
| `agent-kit/domain-schema` | Tables are declared in their domain's `schema.ts`, with a literal name |
| `agent-kit/domain-layout` | No speculative ports, repositories or controllers folders inside a domain |
| `agent-kit/no-raw-sql` | No SQLite driver or hand-written SQL outside domains |
| `agent-kit/no-raw-db-outside-domains` | No Drizzle queries outside domains |
| `agent-kit/effect-core` | Domains and the application layer don't throw, use `async`, make Promises or run Effects |
| `agent-kit/validated-input` | No `unknown`, `Schema.Unknown` or `Schema.Any` |
| `agent-kit/effect-platform-io` | The CLI uses Effect's file system and processes, not Node's |
| `agent-kit/effect-ui` | The workbench has no React, and calls the API through its one client |
| `agent-kit/datatable-url-state` | Table sorting, filters and pages live in the URL |
| `agent-kit/max-file-lines` | 800 lines of code in a module, 2,000 in a test or an app's entry |
| `typescript/*` | No `any`, type assertions (except `as const`) or `!` |

Two lists of exempt files in `.oxlintrc.json` hold code from before a rule. `no-raw-sql-legacy.test.ts` and `type-assertions-legacy.test.ts` make sure they only shrink.

Each rule has a test beside it, and `plugin.test.ts` runs the real Oxlint with the real configuration over a small fixture repository. Oxlint's JavaScript plugins are still an alpha feature, so its version is pinned.

## Project checks

`check-project.ts` checks that each table is declared once, that packages don't depend on each other in a circle, and that no account ids or live secrets are written in the source.
