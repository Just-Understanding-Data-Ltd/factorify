import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { resolve } from "node:path";
import rule from "./effect-ui.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const root = process.cwd();
const uiPage = resolve(root, "apps/workbench/src/features/dashboard/dashboard-page.ts");
const apiClient = resolve(root, "apps/workbench/src/lib/api-client.ts");
const uiTest = resolve(root, "apps/workbench/src/features/dashboard/dashboard-page.test.ts");

new RuleTester({ cwd: root }).run("effect-ui", rule, {
  valid: [
    {
      filename: uiPage,
      code: `
        import { Effect } from "effect";
        import * as UI from "effect/ui";
        import { controlPlaneCatalog } from "@factorify/application/control-plane/catalog";
        export const view = UI;
      `,
    },
    {
      filename: apiClient,
      code: "export const send = (url: string) => fetch(url);",
    },
    {
      filename: apiClient,
      code: "export const login = (url: string) => globalThis.fetch(url);",
    },
    {
      filename: uiTest,
      code: "export const probe = () => fetch('/api/health');",
    },
    {
      filename: resolve(root, "apps/control-plane/src/index.ts"),
      code: "import React from 'react'; fetch('/x');",
    },
    {
      filename: uiPage,
      code: "Button(h, { props: { disabled: busy } }).on('click', save); h.input.disabled(busy);",
    },
  ],
  invalid: [
    ...["Button(h).disabled(busy);", "Button(h, { size: 'xs' }).class('x').disabled(busy).children('Save');"].map((code) => ({
      filename: uiPage,
      code,
      errors: [{ messageId: "buttonDisabled" }],
    })),
    ...[
      "import React from 'react';",
      "import { createRoot } from 'react-dom/client';",
      "import { useQuery } from '@tanstack/react-query';",
      "import { useNavigate } from 'react-router';",
      "import { Link } from 'react-router-dom';",
      "import { useListContext } from 'ra-core';",
      "import { http } from 'msw';",
      "import { faker } from '@faker-js/faker';",
    ].map((code) => ({
      filename: uiPage,
      code,
      errors: [{ messageId: "legacyImport" }],
    })),
    {
      filename: uiTest,
      code: "import { setupServer } from 'msw/node';",
      errors: [{ messageId: "legacyImport" }],
    },
    {
      filename: uiPage,
      code: "const res = fetch('/api/runs');",
      errors: [{ messageId: "rawFetch" }],
    },
    {
      filename: uiPage,
      code: "const res = window.fetch('/api/runs');",
      errors: [{ messageId: "rawFetch" }],
    },
  ],
});
