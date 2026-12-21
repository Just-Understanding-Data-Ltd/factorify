# CLI and worktree development

Run from the repository root or any workspace package directory. Every app/package has a `cli` forwarding script. The checkout root comes from Git, not the invocation's directory. The CLI is built with pure `effect/cli`, `@tx-agent-kit/local-runtime`, and `effect/http` (`HttpClient`).

## Local execution

```sh
pnpm cli org list
pnpm cli workspace create --name "Feature prototype"
pnpm cli members invite --email teammate@example.test --role member
pnpm cli credits balance
pnpm cli feedback create --title "Improve workspace switching" --description "Keep the selected workspace visible"
pnpm cli jobs list
pnpm cli jobs drain
pnpm cli email previews
pnpm cli dev status
pnpm cli dev seed --persona member
```

Local is the default. There is no implicit staging or production target. The CLI obtains real Better Auth sessions, imports the shared application operations, and uses invocation-owned Wrangler platform bindings backed by Miniflare/workerd and the selected database. Normal completion and SIGINT/SIGTERM dispose the runtime and release its lock. `jobs drain` additionally bundles and runs the actual Worker Workflow classes, waits for completion and preserves incomplete outbox work for retry. It does not require a listening server.

The first invocation applies local migrations and creates an owner, organization, workspace and idempotent 1,000-credit fixture through the application/auth operations. `--persona admin` and `--persona member` create distinct authenticated accounts and membership assignments. They retain real role and workspace permission checks. The fixture grant is local-only and has no HTTP endpoint.

The default organization/workspace are saved for each persona. Override them with `--org ID` / `--workspace ID`, or save a verified choice:

```sh
pnpm cli context set --org ID --workspace ID
pnpm cli credits balance --persona member
pnpm cli dev reset --yes
```

Reset deletes this worktree's local databases and persona contexts. It requires explicit confirmation and cannot run while another runtime holds the lock. It keeps source, provider configuration and remote profiles.

Pending emails are locally previewed. Auth reset/invitation links appear in CLI stderr or dev logs; `email previews` lists stored organization outbox emails. Local CLI execution strips external email/payment credentials. Server-side local effects require the explicit `LOCAL_EXTERNAL_EFFECTS=true` setting plus provider configuration.

## Worktrees and the web app

```sh
pnpm worktree:create feature/my-feature
# Optional base ref or skip install/fixture setup:
pnpm worktree:create feature/another HEAD --no-setup
```

The helper creates a checkout inside `<repository>/.worktrees/<branch>`, installs its dependencies and seeds its own local data. Commit shared source changes before creating a worktree from them. Each worktree has its own ignored `state/`, provider-specific persistence, generated runtime files, random local credentials and selected context.

`pnpm dev` (powered by `@tx-agent-kit/local-runtime`) uses the same persistence directory. It acquires exclusive access, assigns available API/web ports, starts connected API/jobs/MCP Workers plus Vite (with `@effect/ui-devtools`), and registers `state/runtime.json` after the API becomes healthy. Binding names include a worktree hash so simultaneous development sessions do not accidentally connect to another worktree's Workers. CLI calls attach through `effect/http` (`HttpClient`) while this runtime is active; they do not create a competing database runtime. On shutdown the registry and lock are removed.

## Builds, tests and live reload

Each server-free CLI invocation imports current application TypeScript. `jobs drain` first awaits `pnpm exec wrangler deploy --dry-run --config apps/worker/wrangler.jsonc --outdir state/runtime/jobs`, then starts Miniflare with the resulting JavaScript. Failed builds abort the invocation. Every drain rebuilds, so edits to imported application code or npm dependencies cannot leave a stale Worker running. No manual build or Cloudflare login is needed.

`pnpm dev` uses Wrangler's Worker bundling/watch loop and Vite browser HMR. Application/Worker edits reload the running Workers; web edits use Vite. Miniflare's [`liveReload`](https://developers.cloudflare.com/workers/testing/miniflare/developing/live-reload/) option injects a browser refresh script into HTML responses. The one-shot CLI has no browser to refresh, and Vite already owns browser development here.

The co-located integration tests use Cloudflare's Vitest plugin to transform TypeScript and run inside workerd. `pnpm test:build` separately builds the website and all three Workers, then uses Wrangler's [`createTestHarness`](https://developers.cloudflare.com/workers/wrangler/api/#createtestharness) from Node to load those exact bundles through `prebuiltWorkerDir`. It verifies signup, authenticated `EdgeApi` operations, native database migrations, service bindings, assets and redirects. CI runs both suites. This implements the prerequisite described in Cloudflare's [custom-build testing guidance](https://developers.cloudflare.com/workers/testing/miniflare/writing-tests/#custom-builds).

The pinned Wrangler harness disables persistence and watches, providing fresh test storage. It is intentionally separate from CLI `getPlatformProxy`/Miniflare persistence and from the long-running `pnpm dev` watcher. Harness cleanup closes its runtime and removes temporary bundles.

## Discoverable, machine-readable commands

```sh
pnpm --silent cli --help
pnpm --silent cli api list
pnpm --silent cli api schema createWorkspace
pnpm --silent cli api call createWorkspace --input '{"name":"Prototype"}'
pnpm --silent cli workspace create --input @request.json
cat request.json | pnpm --silent cli workspace create --input -
pnpm --silent cli workspace create --name Prototype --dry-run
```

Success is a JSON envelope on stdout. Failures are JSON on stderr with a nonzero exit code. `pnpm --silent` removes pnpm's own banners. `--human` prints the data directly as formatted JSON. Named options convert hyphenated names to contract fields, while `--input` supports structured values. Delete operations require `--yes`. A local dry run still initializes the development runtime/fixtures but does not execute the requested operation.

The application operation catalog and `EdgeApi` drive HTTP, typed `makeEdgeClient`, CLI discovery/execution, and MCP surfaces. A newly scaffolded domain immediately gains CLI discovery and CRUD commands. Workspace-scoped operations require both organization membership and workspace access.

## Explicit remote profiles

```sh
pnpm cli auth login --profile staging --url https://staging.your-product.example
pnpm cli credits balance --profile staging --org ID
pnpm cli auth logout --profile staging
```

Device login prints a browser authorization URL/code and polls for a real session. HTTPS is required except on loopback. Named profiles live under `~/.config/tx-agent-kit/` with mode 600. Remote calls use `effect/http` (`HttpClient`). They require explicit organization/workspace fields; local context is never silently copied to a remote profile.

For automation, read a scoped organization key from an environment variable, without placing it in command arguments:

```sh
pnpm cli auth login --profile staging --url https://staging.your-product.example --token-env PRODUCT_API_KEY
```

API keys permit operation scopes or live read/write presets for one organization. Scoped credentials can manage keys when both current role and grant allow it, without delegating broader grants. OAuth uses Better Auth's authorization code/PKCE, consent, audience and the same operation/preset scopes; MCP advertises authorization and protected-resource metadata. Remote delete, ownership transfer and payment entry actions require `--yes`.

`pnpm cli email status` reports whether invitations are local previews, unconfigured or provider-enabled. Local preview mode never sends mail; the Members page provides copyable acceptance links. Pending invitation status means the recipient has not accepted, not that delivery succeeded.

Postgres local execution requires worktree-specific origin URLs. See [database selection](DATABASE.md). `pnpm scaffold:database` changes the implementation and records the user decision; it does not migrate or drop existing data.

See [operation policy](OPERATION-POLICY.md) for live discovery and [the harness](HARNESS.md) for the complete worktree lifecycle, compact output and HTTP recording/replay.
