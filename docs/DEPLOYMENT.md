# Deployment

The starter runs locally by default. No Cloudflare resources are provisioned in this repository and no release is pushed automatically.

1. Run `pnpm scaffold:project <name> <domain>` to create an independent project.
2. From the new project, authenticate the Cloudflare CLI (`wrangler login` or `CLOUDFLARE_API_TOKEN`), set `CLOUDFLARE_ACCOUNT_ID` in the environment (or in your project's Wrangler config), and run `pnpm provision staging`.
3. Create a `<name>-services` 1Password vault and `staging`/`prod` items matching the generated `op://` references. Configure Stripe/Resend/Google only when those providers are needed; remove unused provider references from the generated secret template. No plaintext env file belongs in git.
4. Set the subscription price, top-up price/credit quantity, Stripe publishable key and email sender in the Worker environment's non-secret variables. Ensure the domain's Cloudflare zone exists for the API custom domain.
5. Run the local quality gates (`pnpm lint`, `pnpm type-check`, `pnpm test`, `pnpm agents:check`) and `pnpm deploy:dry-run`.
6. Run `pnpm deploy:staging`. It applies control and shard migrations, deploys jobs/API/MCP, and pipes 1Password injection directly into Wrangler secret bulk. Missing real bindings stop deployment.
7. Verify the configured staging domain, real signup/organization flow, billing test mode, queue consumption and Workflow completion before promoting production.

Production is explicit via `pnpm deploy:prod` or the manual Release Workers workflow. GitHub environments should require reviewers for prod. Configure the Cloudflare API token, `CLOUDFLARE_ACCOUNT_ID` and 1Password service-account token in GitHub, scoped to this project's resources.

Provisioning is a one-shot CLI helper. Database and Hyperdrive ids persist after each successful creation. If queue/bucket creation partially fails, inspect resource state before rerunning; automatic reconciliation is still pending. Automated DNS inspection, Stripe catalog creation and 1Password vault/item creation are also pending.

Generated migrations wrap tenant-schema changes with trigger removal/reinstallation so SQLite table replacement does not strand references in financial triggers. Review every migration before remote application. Pure trigger changes need an explicit migration; changing the domain SQL file alone does not update a deployed database.

Local Arize Phoenix (`docker-compose.phoenix.yml`) has a separate Compose project and loopback ports (`127.0.0.1:6006` UI/OTLP HTTP, `127.0.0.1:4317` OTLP gRPC). It is excluded from release configuration and the new-project secret templates.
