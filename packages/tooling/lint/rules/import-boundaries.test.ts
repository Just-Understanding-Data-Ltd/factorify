import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./import-boundaries.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const domain = resolve(root, "packages/domains/queues/src/service.ts");
const domainTest = resolve(root, "packages/domains/queues/src/service.test.ts");
const useCase = resolve(root, "packages/application/src/control-plane/use-cases/queues.ts");
const app = resolve(root, "apps/control-plane/src/index.ts");
const appTest = resolve(root, "apps/control-plane/src/index.test.ts");
const worker = resolve(root, "packages/worker/src/worker-loop.ts");
const claude = resolve(root, "packages/providers/claude/src/index.ts");
const provider = (file: string) => resolve(root, "packages/providers", file);
const media = resolve(root, "packages/media/elevenlabs/src/provider.ts");
const browser = resolve(root, "apps/workbench/src/domain/types.ts");
const sdk = resolve(root, "packages/sdk/src/engine.ts");
const vertical = resolve(root, "verticals/example/index.ts");

const reported = (messageId: string, filename: string, imports: ReadonlyArray<string>) =>
  imports.map((code) => ({ filename, code, errors: [{ messageId }] }));

new RuleTester({ cwd: root }).run("import-boundaries", rule, {
  valid: [
    { filename: domain, code: "import { makeAudit } from '@tx-agent-kit/audit'; import { queues } from './schema';" },
    { filename: domain, code: "import { workers } from '@tx-agent-kit/hosts/schema'; import { WebhookTrigger } from '@tx-agent-kit/factories/api';" },
    { filename: domain, code: "import { describeSqliteFailure } from '@tx-agent-kit/runtime';" },
    { filename: domainTest, code: "import { rowBuilder } from '@tx-agent-kit/testing'; import { createWorkersFactory } from '@tx-agent-kit/hosts/testing'; import { seed } from './testing';" },
    { filename: resolve(root, "packages/domains/queues/src/testing.ts"), code: "import { rowBuilder } from '@tx-agent-kit/testing';" },
    { filename: useCase, code: "import { makeQueues } from '@tx-agent-kit/queues'; import { queues } from '@tx-agent-kit/queues/schema';" },
    { filename: app, code: "import { makeEventBus } from '@tx-agent-kit/application/control-plane'; import { sha256Hex } from '@tx-agent-kit/application/control-plane/worker';" },
    { filename: app, code: "import { controlPlaneCatalog } from '@tx-agent-kit/application/control-plane/catalog'; import { config } from '@tx-agent-kit/config';" },
    { filename: app, code: "import { createWorker } from '@tx-agent-kit/worker';" },
    { filename: worker, code: "import { sha256Hex } from '@tx-agent-kit/application/control-plane/worker'; import { StepError } from '@tx-agent-kit/sdk'; import { runWorkflow } from '@tx-agent-kit/sdk/engine'; import { boundedTurn } from '@tx-agent-kit/provider-core'; import { runProcess } from '@tx-agent-kit/provider-core/node'; import { AGENT_PROVIDERS } from '@tx-agent-kit/provider-registry';" },
    { filename: domain, code: "import { PROVIDER_CATALOG } from '@tx-agent-kit/provider-registry/catalog'; import { ProviderModelSchema } from '@tx-agent-kit/provider-core/model';" },
    { filename: domain, code: "import { RewardFormulaSchema } from '@tx-agent-kit/sdk/factory-settings';" },
    { filename: browser, code: "import { AgentSettings } from '@tx-agent-kit/sdk/settings';" },
    { filename: browser, code: "import { AGENT_PROTOCOLS } from '@tx-agent-kit/provider-registry/catalog'; import { ProviderModelSchema } from '@tx-agent-kit/provider-core/model';" },
    { filename: claude, code: "import { spawn } from 'node:child_process'; import { chosenModel } from '@tx-agent-kit/provider-core'; import { cliProvider } from '@tx-agent-kit/provider-core/node'; import { claudeInfo } from './info';" },
    { filename: provider("claude/src/index.test.ts"), code: "import { describeProvider } from '@tx-agent-kit/provider-testing';" },
    { filename: provider("cursor/src/index.ts"), code: "import { acpProvider } from '@tx-agent-kit/provider-acp';" },
    { filename: provider("testing/src/contract.ts"), code: "import { boundedTurn } from '@tx-agent-kit/provider-core';" },
    { filename: provider("registry/src/index.ts"), code: "import { claudeProvider } from '@tx-agent-kit/provider-claude';" },
    { filename: provider("registry/src/catalog.ts"), code: "import { claudeInfo } from '@tx-agent-kit/provider-claude/info';" },
    { filename: worker, code: "import { mediaCapability } from '@tx-agent-kit/media-core'; import { makeMedia } from '@tx-agent-kit/media-core/node'; import { elevenLabs } from '@tx-agent-kit/media-elevenlabs';" },
    { filename: media, code: "import { callProvider } from '@tx-agent-kit/media-core'; import { elevenLabsModels } from './models';" },
    { filename: appTest, code: "import { signWebhookPayload } from '@tx-agent-kit/factories/testing';" },
    { filename: browser, code: "import { Effect } from 'effect'; import { AttachmentRefSchema } from '@tx-agent-kit/application/control-plane/schemas'; import { makeControlPlaneClient } from '@tx-agent-kit/application/control-plane/catalog';" },
    { filename: browser, code: "const text = 'import { db } from drizzle-orm';" },
    { filename: sdk, code: "import { Activity } from 'effect/workflow';" },
    { filename: vertical, code: "import { step, workflow } from '@tx-agent-kit/sdk';" },
  ],
  invalid: [
    ...reported("domain", app, [
      "import { putR2Buffer } from '@tx-agent-kit/factory-runs';",
      "import type { WebhookTrigger } from '@tx-agent-kit/factories/api';",
      "export { queues } from '@tx-agent-kit/queues/schema';",
      "const agents = import('@tx-agent-kit/agents');",
      "import { queues } from '../../../packages/domains/queues/src/schema';",
    ]),
    ...reported("domain", appTest, ["import { makeAudit } from '@tx-agent-kit/audit';"]),
    ...reported("domain", browser, ["import { WebhookTrigger } from '@tx-agent-kit/factories/api';"]),
    ...reported("domain", worker, [
      "import { putR2Buffer } from '@tx-agent-kit/factory-runs';",
      "import type { WebhookTrigger } from '@tx-agent-kit/factories/api';",
      "import { queues } from '../../domains/queues/src/schema';",
    ]),
    ...reported("store", worker, [
      "import { openSqliteDb } from '@tx-agent-kit/application/control-plane';",
      "import { eq } from 'drizzle-orm';",
      "const sqlite = import('node:sqlite');",
    ]),
    ...reported("private", app, ["import { runProcess } from '@tx-agent-kit/worker/src/client';"]),
    ...reported("client", browser, [
      "import { createWorker } from '@tx-agent-kit/worker';",
      "import { sha256Hex } from '@tx-agent-kit/application/control-plane/worker';",
      "import { makeEventBus } from '@tx-agent-kit/application/control-plane';",
      "import { describeSqliteFailure } from '@tx-agent-kit/runtime';",
      "import { eq } from 'drizzle-orm';",
      "const db = import('drizzle-orm/node-sqlite');",
    ]),
    ...reported("provider", claude, [
      "import { codexProvider } from '@tx-agent-kit/provider-codex';",
      "import { codexInfo } from '@tx-agent-kit/provider-codex/info';",
      "import { AGENT_PROVIDERS } from '@tx-agent-kit/provider-registry';",
      "import { PROVIDER_CATALOG } from '@tx-agent-kit/provider-registry/catalog';",
      "import type { AgentSession } from '@tx-agent-kit/agents';",
      "import { sha256Hex } from '@tx-agent-kit/application/control-plane/worker';",
      "import { describeSqliteFailure } from '@tx-agent-kit/runtime';",
      "import { runProcess } from '@tx-agent-kit/provider-core/src/process';",
    ]),
    ...reported("provider", provider("core/src/cli.ts"), [
      "import { claudeProvider } from '@tx-agent-kit/provider-claude';",
      "import { acpProvider } from '@tx-agent-kit/provider-acp';",
      "import { StepError } from '@tx-agent-kit/sdk';",
    ]),
    ...reported("provider", provider("acp/src/index.ts"), ["import { cursorProvider } from '@tx-agent-kit/provider-cursor';"]),
    ...reported("provider", provider("testing/src/contract.ts"), ["import { acpProvider } from '@tx-agent-kit/provider-acp';"]),
    // The names must reach a browser without the programs behind them.
    ...reported("provider", provider("registry/src/catalog.ts"), ["import { claudeProvider } from '@tx-agent-kit/provider-claude';"]),
    ...reported("testing", claude, ["import { describeProvider } from '@tx-agent-kit/provider-testing';"]),
    ...[domain, useCase, app, appTest].flatMap((filename) =>
      reported("runner", filename, [
        "import { AGENT_PROVIDERS } from '@tx-agent-kit/provider-registry';",
        "import { runProcess } from '@tx-agent-kit/provider-core/node';",
      ]),
    ),
    ...reported("private", worker, [
      "import { claudeProvider } from '@tx-agent-kit/provider-claude';",
      "import { claudeInfo } from '@tx-agent-kit/provider-claude/info';",
    ]),
    ...reported("client", browser, ["import { boundedTurn } from '@tx-agent-kit/provider-core';"]),
    ...reported("testing", media, ["import { fakeMedia } from '@tx-agent-kit/media-core/testing';"]),
    ...reported("testing", domain, [
      "import { seed } from './testing';",
      "import { rowBuilder } from '@tx-agent-kit/testing';",
      "import { createWorkersFactory } from '@tx-agent-kit/hosts/testing';",
    ]),
    ...[domain, domainTest, useCase, app, worker, vertical].flatMap((filename) =>
      reported("workflow", filename, [
        "import { Workflow } from 'effect/workflow';",
        "import { make } from 'effect/workflow/Activity';",
        "const engine = import('effect/workflow');",
      ]),
    ),
    ...reported("upward", domain, [
      "import { makeEventBus } from '@tx-agent-kit/application/control-plane';",
      "import { controlPlaneCatalog } from '@tx-agent-kit/application/control-plane/catalog';",
    ]),
    ...reported("private", domain, [
      "export { workers } from '@tx-agent-kit/hosts/src/service';",
      "type Host = import('@tx-agent-kit/hosts/src/service').Host;",
      "const hosts = require('@tx-agent-kit/hosts/src/service');",
      "import hosts = require('@tx-agent-kit/hosts/src/service');",
      "const hosts = import(`@tx-agent-kit/hosts/src/service`);",
    ]),
    ...reported("private", app, ["import { store } from '@tx-agent-kit/application/control-plane/db/sqlite';"]),
    ...reported("relative", domain, [
      "import { workers } from '../../hosts/src/schema';",
      "import { describeSqliteFailure } from '../../../runtime/src/index';",
    ]),
    ...reported("relative", useCase, ["import { queues } from '../../../../domains/queues/src/schema';"]),
  ],
});
