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
const media = resolve(root, "packages/media/elevenlabs/src/provider.ts");
const browser = resolve(root, "apps/workbench/src/domain/types.ts");

const reported = (messageId: string, filename: string, imports: ReadonlyArray<string>) =>
  imports.map((code) => ({ filename, code, errors: [{ messageId }] }));

new RuleTester({ cwd: root }).run("import-boundaries", rule, {
  valid: [
    { filename: domain, code: "import { makeAudit } from '@tx-agent-kit/audit'; import { queues } from './schema';" },
    { filename: domain, code: "import { workers } from '@tx-agent-kit/hosts/schema'; import { StagePlan } from '@tx-agent-kit/factories/api';" },
    { filename: domain, code: "import { describeSqliteFailure } from '@tx-agent-kit/runtime';" },
    { filename: domainTest, code: "import { rowBuilder } from '@tx-agent-kit/testing'; import { createWorkersFactory } from '@tx-agent-kit/hosts/testing'; import { seed } from './testing';" },
    { filename: resolve(root, "packages/domains/queues/src/testing.ts"), code: "import { rowBuilder } from '@tx-agent-kit/testing';" },
    { filename: useCase, code: "import { makeQueues } from '@tx-agent-kit/queues'; import { queues } from '@tx-agent-kit/queues/schema';" },
    { filename: app, code: "import { makeEventBus } from '@tx-agent-kit/application/control-plane'; import { sha256Hex } from '@tx-agent-kit/application/control-plane/worker';" },
    { filename: app, code: "import { controlPlaneCatalog } from '@tx-agent-kit/application/control-plane/catalog'; import { config } from '@tx-agent-kit/config';" },
    { filename: app, code: "import { createWorker } from '@tx-agent-kit/worker';" },
    { filename: worker, code: "import { sha256Hex } from '@tx-agent-kit/application/control-plane/worker'; import { StepError } from '@tx-agent-kit/sdk'; import { runWorkflow } from '@tx-agent-kit/sdk/engine'; import { runProcess } from './subprocess';" },
    { filename: worker, code: "import { mediaCapability } from '@tx-agent-kit/media-core'; import { makeMedia } from '@tx-agent-kit/media-core/node'; import { elevenLabs } from '@tx-agent-kit/media-elevenlabs';" },
    { filename: media, code: "import { callProvider } from '@tx-agent-kit/media-core'; import { elevenLabsModels } from './models';" },
    { filename: appTest, code: "import { signWebhookPayload } from '@tx-agent-kit/factories/testing';" },
    { filename: browser, code: "import { Effect } from 'effect'; import { AttachmentRefSchema } from '@tx-agent-kit/application/control-plane/schemas'; import { makeControlPlaneClient } from '@tx-agent-kit/application/control-plane/catalog';" },
    { filename: browser, code: "const text = 'import { db } from drizzle-orm';" },
  ],
  invalid: [
    ...reported("domain", app, [
      "import { putR2Buffer } from '@tx-agent-kit/factory-runs';",
      "import type { StagePlan } from '@tx-agent-kit/factories/api';",
      "export { queues } from '@tx-agent-kit/queues/schema';",
      "const agents = import('@tx-agent-kit/agents');",
      "import { queues } from '../../../packages/domains/queues/src/schema';",
    ]),
    ...reported("domain", appTest, ["import { makeAudit } from '@tx-agent-kit/audit';"]),
    ...reported("domain", browser, ["import { StagePlan } from '@tx-agent-kit/factories/api';"]),
    ...reported("domain", worker, [
      "import { putR2Buffer } from '@tx-agent-kit/factory-runs';",
      "import type { StagePlan } from '@tx-agent-kit/factories/api';",
      "import { queues } from '../../domains/queues/src/schema';",
    ]),
    ...reported("store", worker, [
      "import { openSqliteDb } from '@tx-agent-kit/application/control-plane';",
      "import { eq } from 'drizzle-orm';",
      "const sqlite = import('node:sqlite');",
    ]),
    ...reported("private", app, ["import { runProcess } from '@tx-agent-kit/worker/src/subprocess';"]),
    ...reported("client", browser, [
      "import { createWorker } from '@tx-agent-kit/worker';",
      "import { sha256Hex } from '@tx-agent-kit/application/control-plane/worker';",
      "import { makeEventBus } from '@tx-agent-kit/application/control-plane';",
      "import { describeSqliteFailure } from '@tx-agent-kit/runtime';",
      "import { eq } from 'drizzle-orm';",
      "const db = import('drizzle-orm/node-sqlite');",
    ]),
    ...reported("testing", media, ["import { fakeMedia } from '@tx-agent-kit/media-core/testing';"]),
    ...reported("testing", domain, [
      "import { seed } from './testing';",
      "import { rowBuilder } from '@tx-agent-kit/testing';",
      "import { createWorkersFactory } from '@tx-agent-kit/hosts/testing';",
    ]),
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
