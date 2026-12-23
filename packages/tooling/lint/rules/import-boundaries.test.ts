import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./import-boundaries.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const root = process.cwd();
const domain = resolve(root, "packages/domains/queues/src/service.ts");
const domainTest = resolve(root, "packages/domains/queues/src/service.test.ts");
const useCase = resolve(root, "packages/application/src/features/queues/use-cases.ts");
const app = resolve(root, "apps/control-plane/src/index.ts");
const appTest = resolve(root, "apps/control-plane/src/index.test.ts");
const worker = resolve(root, "packages/worker/src/worker-loop.ts");
const claude = resolve(root, "packages/providers/claude/src/index.ts");
const provider = (file: string) => resolve(root, "packages/providers", file);
const media = resolve(root, "packages/media/elevenlabs/src/provider.ts");
const browser = resolve(root, "apps/workbench/src/lib/types.ts");
const sdk = resolve(root, "packages/sdk/src/engine.ts");
const vertical = resolve(root, "verticals/example/index.ts");

const reported = (messageId: string, filename: string, imports: ReadonlyArray<string>) =>
  imports.map((code) => ({ filename, code, errors: [{ messageId }] }));

new RuleTester({ cwd: root }).run("import-boundaries", rule, {
  valid: [
    { filename: domain, code: "import { makeAudit } from '@domains/audit'; import { queues } from './schema';" },
    { filename: domain, code: "import { workers } from '@domains/hosts/schema'; import { WebhookTrigger } from '@domains/factories/api';" },
    { filename: domain, code: "import { describeSqliteFailure } from '@factorify/runtime';" },
    { filename: domainTest, code: "import { rowBuilder } from '@factorify/testing'; import { createWorkersFactory } from '@domains/hosts/testing'; import { seed } from './testing';" },
    { filename: resolve(root, "packages/domains/queues/src/testing.ts"), code: "import { rowBuilder } from '@factorify/testing';" },
    { filename: useCase, code: "import { makeQueues } from '@domains/queues'; import { queues } from '@domains/queues/schema';" },
    { filename: app, code: "import { makeEventBus } from '@factorify/application/control-plane'; import { sha256Hex } from '@factorify/application/control-plane/worker';" },
    { filename: app, code: "import { controlPlaneCatalog } from '@factorify/application/control-plane/catalog'; import { config } from '@factorify/config';" },
    { filename: app, code: "import { createWorker } from '@factorify/worker';" },
    { filename: worker, code: "import { sha256Hex } from '@factorify/application/control-plane/worker'; import { StepError } from '@factorify/sdk'; import { runWorkflow } from '@factorify/sdk/engine'; import { boundedTurn } from '@factorify/provider-core'; import { runProcess } from '@factorify/provider-core/node'; import { AGENT_PROVIDERS } from '@factorify/provider-registry';" },
    { filename: domain, code: "import { PROVIDER_CATALOG } from '@factorify/provider-registry/catalog'; import { ProviderModelSchema } from '@factorify/provider-core/model';" },
    { filename: domain, code: "import { RewardFormulaSchema } from '@factorify/sdk/factory-settings';" },
    { filename: browser, code: "import { AgentSettings } from '@factorify/sdk/settings'; import { ReviewPage } from '@factorify/sdk/review';" },
    { filename: browser, code: "import { AGENT_PROTOCOLS } from '@factorify/provider-registry/catalog'; import { ProviderModelSchema } from '@factorify/provider-core/model';" },
    { filename: claude, code: "import { spawn } from 'node:child_process'; import { chosenModel } from '@factorify/provider-core'; import { cliProvider } from '@factorify/provider-core/node'; import { claudeInfo } from './info';" },
    { filename: provider("claude/src/index.test.ts"), code: "import { describeProvider } from '@factorify/provider-testing';" },
    { filename: provider("cursor/src/index.ts"), code: "import { acpProvider } from '@factorify/provider-acp';" },
    { filename: provider("testing/src/contract.ts"), code: "import { boundedTurn } from '@factorify/provider-core';" },
    { filename: provider("registry/src/index.ts"), code: "import { claudeProvider } from '@factorify/provider-claude';" },
    { filename: provider("registry/src/catalog.ts"), code: "import { claudeInfo } from '@factorify/provider-claude/info';" },
    { filename: worker, code: "import { mediaCapability } from '@factorify/media-core'; import { makeMedia } from '@factorify/media-core/node'; import { elevenLabs } from '@factorify/media-elevenlabs';" },
    { filename: media, code: "import { callProvider } from '@factorify/media-core'; import { elevenLabsModels } from './models';" },
    { filename: appTest, code: "import { signWebhookPayload } from '@domains/factories/testing';" },
    { filename: browser, code: "import { Effect } from 'effect'; import { AttachmentRefSchema } from '@factorify/application/control-plane/schemas'; import { makeControlPlaneClient } from '@factorify/application/control-plane/catalog';" },
    { filename: browser, code: "const text = 'import { db } from drizzle-orm';" },
    { filename: sdk, code: "import { Activity } from 'effect/workflow';" },
    { filename: sdk, code: "import { AgentUsage } from '@factorify/provider-core'; import { mediaCapability } from '@factorify/media-core';" },
    { filename: resolve(root, "packages/optimizer/src/index.ts"), code: "import { workflow } from '@factorify/sdk';" },
    { filename: resolve(root, "packages/config/src/index.test.ts"), code: "import { run } from '@factorify/testing/testing';" },
    { filename: vertical, code: "import { step, workflow } from '@factorify/sdk';" },
  ],
  invalid: [
    ...reported("domain", app, [
      "import { putR2Buffer } from '@domains/factory-runs';",
      "import type { WebhookTrigger } from '@domains/factories/api';",
      "export { queues } from '@domains/queues/schema';",
      "const agents = import('@domains/agents');",
      "import { queues } from '../../../packages/domains/queues/src/schema';",
    ]),
    ...reported("domain", appTest, ["import { makeAudit } from '@domains/audit';"]),
    ...reported("domain", browser, ["import { WebhookTrigger } from '@domains/factories/api';"]),
    ...reported("domain", worker, [
      "import { putR2Buffer } from '@domains/factory-runs';",
      "import type { WebhookTrigger } from '@domains/factories/api';",
      "import { queues } from '../../domains/queues/src/schema';",
    ]),
    ...reported("store", worker, [
      "import { openSqliteDb } from '@factorify/application/control-plane';",
      "import { eq } from 'drizzle-orm';",
      "const sqlite = import('node:sqlite');",
    ]),
    ...reported("private", app, ["import { runProcess } from '@factorify/worker/src/client';"]),
    ...reported("client", browser, [
      "import { createWorker } from '@factorify/worker';",
      "import { sha256Hex } from '@factorify/application/control-plane/worker';",
      "import { makeEventBus } from '@factorify/application/control-plane';",
      "import { describeSqliteFailure } from '@factorify/runtime';",
      "import { eq } from 'drizzle-orm';",
      "const db = import('drizzle-orm/node-sqlite');",
    ]),
    ...reported("provider", claude, [
      "import { codexProvider } from '@factorify/provider-codex';",
      "import { codexInfo } from '@factorify/provider-codex/info';",
      "import { AGENT_PROVIDERS } from '@factorify/provider-registry';",
      "import { PROVIDER_CATALOG } from '@factorify/provider-registry/catalog';",
      "import type { AgentSession } from '@domains/agents';",
      "import { sha256Hex } from '@factorify/application/control-plane/worker';",
      "import { describeSqliteFailure } from '@factorify/runtime';",
      "import { runProcess } from '@factorify/provider-core/src/process';",
    ]),
    ...reported("provider", provider("core/src/cli.ts"), [
      "import { claudeProvider } from '@factorify/provider-claude';",
      "import { acpProvider } from '@factorify/provider-acp';",
      "import { StepError } from '@factorify/sdk';",
    ]),
    ...reported("provider", provider("acp/src/index.ts"), ["import { cursorProvider } from '@factorify/provider-cursor';"]),
    ...reported("provider", provider("testing/src/contract.ts"), ["import { acpProvider } from '@factorify/provider-acp';"]),
    // The names must reach a browser without the programs behind them.
    ...reported("provider", provider("registry/src/catalog.ts"), ["import { claudeProvider } from '@factorify/provider-claude';"]),
    ...reported("testing", claude, ["import { describeProvider } from '@factorify/provider-testing';"]),
    ...[domain, useCase, app, appTest].flatMap((filename) =>
      reported("runner", filename, [
        "import { AGENT_PROVIDERS } from '@factorify/provider-registry';",
        "import { runProcess } from '@factorify/provider-core/node';",
      ]),
    ),
    ...reported("private", worker, [
      "import { claudeProvider } from '@factorify/provider-claude';",
      "import { claudeInfo } from '@factorify/provider-claude/info';",
    ]),
    ...reported("client", browser, ["import { boundedTurn } from '@factorify/provider-core';"]),
    ...reported("testing", media, ["import { fakeMedia } from '@factorify/media-core/testing';"]),
    ...reported("testing", domain, [
      "import { seed } from './testing';",
      "import { seed } from './testing.js';",
      "import { rowBuilder } from '@factorify/testing';",
      "import { createWorkersFactory } from '@domains/hosts/testing';",
    ]),
    ...[domain, domainTest, useCase, app, worker, vertical].flatMap((filename) =>
      reported("workflow", filename, [
        "import { Workflow } from 'effect/workflow';",
        "import { make } from 'effect/workflow/Activity';",
        "const engine = import('effect/workflow');",
      ]),
    ),
    ...reported("upward", domain, [
      "import { makeEventBus } from '@factorify/application/control-plane';",
      "import { controlPlaneCatalog } from '@factorify/application/control-plane/catalog';",
      "import { createWorker } from '@factorify/worker';",
    ]),
    ...reported("upward", useCase, ["import { createWorker } from '@factorify/worker';"]),
    // The last one is a package that nobody has given a place yet.
    ...["sdk", "config", "runtime", "testing", "media/core", "media/elevenlabs", "optimizer", "brand-new"].flatMap((name) =>
      reported("upward", resolve(root, "packages", name, "src/index.ts"), [
        "import { sha256Hex } from '@factorify/application/control-plane/worker';",
        "import { WebhookTrigger } from '@domains/factories/api';",
        "import { createWorker } from '@factorify/worker';",
        "import { AGENT_PROVIDERS } from '@factorify/provider-registry';",
      ]),
    ),
    ...reported("upward", sdk, ["import { config } from '@factorify/config';"]),
    ...reported("upward", media, ["import { step } from '@factorify/sdk';"]),
    ...reported("private", domain, [
      "export { workers } from '@domains/hosts/src/service';",
      "type Host = import('@domains/hosts/src/service').Host;",
      "const hosts = require('@domains/hosts/src/service');",
      "import hosts = require('@domains/hosts/src/service');",
      "const hosts = import(`@domains/hosts/src/service`);",
    ]),
    ...reported("private", app, ["import { store } from '@factorify/application/platform/db/sqlite';"]),
    ...reported("relative", domain, [
      "import { workers } from '../../hosts/src/schema';",
      "import { describeSqliteFailure } from '../../../runtime/src/index';",
    ]),
    ...reported("relative", useCase, ["import { queues } from '../../../../domains/queues/src/schema';"]),
  ],
});
