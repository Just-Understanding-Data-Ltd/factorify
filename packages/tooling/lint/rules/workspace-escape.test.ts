import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./workspace-escape.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const root = process.cwd();

new RuleTester({ cwd: root }).run("workspace-escape", rule, {
  valid: [
    { filename: resolve(root, "apps/cli/src/factorify-cli.ts"), code: "import { print } from './print';" },
    { filename: resolve(root, "apps/cli/src/factorify-cli.ts"), code: "import { makeControlPlaneClient } from '@factorify/application/control-plane/catalog';" },
    { filename: resolve(root, "verticals/example/index.ts"), code: "import { Facts } from './facts';" },
    { filename: resolve(root, "apps/workbench/src/features/runs/workflows-page.ts"), code: "import { Card } from '../../components/ui/card';" },
  ],
  invalid: [
    { filename: resolve(root, "apps/cli/src/factorify-cli.ts"), code: "const client = import('../../control-plane/src/client');" },
    { filename: resolve(root, "packages/media/elevenlabs/src/provider.ts"), code: "import { callProvider } from '../../core/src/http';" },
    { filename: resolve(root, "apps/control-plane/src/index.ts"), code: "import { settings } from '../../cli/src/settings';" },
    { filename: resolve(root, "packages/application/src/workflows/notes.ts"), code: "import { Notes } from '../../../domains/notes/src/service';" },
    { filename: resolve(root, "packages/providers/cursor/src/index.ts"), code: "import { claudeInfo } from '../../claude/src/info';" },
    { filename: resolve(root, "apps/control-plane/src/index.ts"), code: "import { queues } from '../../../packages/domains/queues/src/schema';" },
    { filename: resolve(root, "packages/worker/src/worker-loop.ts"), code: "import { queues } from '../../domains/queues/src/schema';" },
    { filename: resolve(root, "packages/domains/queues/src/service.ts"), code: "import { workers } from '../../hosts/src/schema';" },
    { filename: resolve(root, "packages/domains/queues/src/service.ts"), code: "import { describeSqliteFailure } from '../../../runtime/src/index';" },
    // Verticals and the files at the root are in no package.
    { filename: resolve(root, "verticals/example/index.ts"), code: "import { queues } from '../../packages/domains/queues/src/schema';" },
    { filename: resolve(root, "packages/domains/queues/src/service.ts"), code: "import { plugin } from '../../../../verticals/example/index';" },
  ].map((example) => ({ ...example, errors: [{ messageId: "escape" }] })),
});
