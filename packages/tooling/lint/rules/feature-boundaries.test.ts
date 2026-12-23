import { resolve } from "node:path";
import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import rule from "./feature-boundaries.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const root = process.cwd();
const application = (file: string) => resolve(root, "packages/application/src", file);
const web = (file: string) => resolve(root, "apps/workbench/src", file);

const errors = (messageId: string, examples: ReadonlyArray<{ readonly filename: string; readonly code: string }>) =>
  examples.map((example) => ({ ...example, errors: [{ messageId }] }));

new RuleTester({ cwd: root }).run("feature-boundaries", rule, {
  valid: [
    { filename: application("features/runs/use-cases.ts"), code: "import * as contract from './contract';" },
    { filename: application("features/runs/use-cases.ts"), code: "import { useCase } from '../../platform/use-case'; import { claimNextRun } from '../../workflows/dispatch';" },
    { filename: application("features/runs/use-cases.ts"), code: "import { getRun } from '@domains/factory-runs';" },
    { filename: application("features/runs/use-cases.test.ts"), code: "import { pushRuns } from '../queues/use-cases';" },
    { filename: application("use-cases.ts"), code: "import * as runs from './features/runs/use-cases';" },
    { filename: application("platform/use-case.ts"), code: "import type { Dispatch } from '../workflows/dispatch';" },
    { filename: application("platform/config-store.ts"), code: "import { words } from './words'; import { inTransaction } from '@factorify/runtime';" },
    { filename: application("platform/testing.ts"), code: "import { makeDispatch } from '../workflows/dispatch';" },
    { filename: web("features/runs/run-page.ts"), code: "import { workersQuery } from '@wb/features/ops/queries'; import { Button } from '@wb/components/ui/button';" },
    { filename: web("features/runs/run-page.ts"), code: "import { RunTimeline } from './components/run-timeline';" },
    { filename: web("features/runs/run-page.play.test.ts"), code: "import { openApp } from '@wb/app/app';" },
    { filename: web("app/route-view.ts"), code: "import { RunPage } from '@wb/features/runs/run-page';" },
    { filename: web("lib/queries.ts"), code: "import { api } from './api-client'; import { Card } from '@wb/components/ui/card'; import { Effect } from 'effect';" },
  ],
  invalid: [
    ...errors("application", [
      { filename: application("features/comparisons/use-cases.ts"), code: "import { announceAnnotation } from '../annotations/use-cases';" },
      { filename: application("features/comparisons/contract.ts"), code: "export { AnnotationSchema } from '../annotations/contract';" },
      { filename: application("features/comparisons/use-cases.ts"), code: "const other = import('../annotations');" },
    ]),
    ...errors("applicationShared", [
      { filename: application("platform/use-case.ts"), code: "import type { Run } from '../features/runs/contract';" },
      { filename: application("workflows/dispatch.ts"), code: "import { getRun } from '../features/runs/use-cases';" },
    ]),
    ...errors("platform", [
      { filename: application("platform/words.ts"), code: "import { makeDispatch } from '../workflows/dispatch';" },
      { filename: application("platform/db/sqlite.ts"), code: "import { controlPlaneUseCases } from '../../use-cases';" },
    ]),
    ...errors("web", [
      { filename: web("features/dashboard/factories-card.ts"), code: "import { entryDrawing } from '@wb/features/runs/entry-graph';" },
      { filename: web("features/dashboard/factories-card.ts"), code: "import { entryDrawing } from '../runs/components/queries-table';" },
      { filename: web("features/dashboard/components/factories-card.ts"), code: "export { RunPage } from '../../runs/run-page';" },
      { filename: web("features/dashboard/queries.ts"), code: "import type { Run } from '@wb/features/runs/components/queries';" },
      { filename: web("features/dashboard/dashboard-page.ts"), code: "const page = import('../runs/run-page');" },
      { filename: web("features/dashboard/dashboard-page.ts"), code: "export * from '@wb/features/runs';" },
      { filename: web("features/dashboard/dashboard-page.ts"), code: "import { RunPage } from '@wb/lib/../features/runs/run-page';" },
    ]),
    ...errors("webShared", [
      { filename: web("components/shared/run-link.ts"), code: "import { runQuery } from '@wb/features/runs/queries';" },
      { filename: web("lib/run-entries.ts"), code: "import { history } from '../features/runs/workflow-history';" },
    ]),
    ...errors("app", [
      { filename: web("features/runs/run-page.ts"), code: "import { routes } from '@wb/app/routes';" },
      { filename: web("features/runs/components/run-table.ts"), code: "import { routes } from '../../../app/routes';" },
      { filename: web("components/shared/run-link.ts"), code: "import { App } from '../../app/app';" },
      { filename: web("lib/routes.ts"), code: "import { App } from '@wb/app/app';" },
      { filename: web("features/runs/run-page.ts"), code: "import '@wb/main';" },
      { filename: web("lib/routes.ts"), code: "import { button } from '../testing';" },
      { filename: web("features/runs/run-page.ts"), code: "import { factoryRow } from '@wb/testing/fixtures';" },
    ]),
  ],
});
