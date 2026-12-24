import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const exclude = ["**/node_modules/**", "**/dist/**"];
const endToEnd = "{apps,packages,verticals}/**/*.e2e.test.ts";

const product = {
  // The workbench's modules import each other as `@wb/...`, and it loads the verticals' review pages. See its vite.config.ts.
  resolve: {
    alias: {
      "@wb": fileURLToPath(new URL("./apps/workbench/src", import.meta.url)),
      "@verticals": fileURLToPath(new URL("./verticals", import.meta.url)),
    },
    // A private vertical is a link to the main checkout in every other one, whose own copies its tests would load.
    dedupe: ["effect", "@effect/vitest", "@factorify/sdk"],
  },
  test: {
    environment: "node",
    setupFiles: ["./packages/providers/testing/src/no-agents.ts"],
    // Long enough for a test that starts programs on a busy machine: only one that hangs should run into it.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // What a test sets with `vi.stubEnv` or `vi.stubGlobal` is put back before the next one.
    unstubEnvs: true,
    unstubGlobals: true,
  },
};

export default defineConfig({
  test: {
    globalSetup: ["./packages/tooling/worktree/before-tests.ts"],
    projects: [
      {
        ...product,
        test: { ...product.test, name: "unit", include: ["{apps,packages,verticals}/**/*.test.ts"], exclude: [...exclude, "packages/tooling/**", endToEnd] },
      },
      // A real control plane with real workers, which is slow. `pnpm test:quick` leaves these out.
      { ...product, test: { ...product.test, name: "e2e", include: [endToEnd], exclude } },
      { test: { name: "lint", environment: "node", include: ["packages/tooling/**/*.test.ts"], exclude } },
    ],
  },
});
