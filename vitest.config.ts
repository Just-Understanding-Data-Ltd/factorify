import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const exclude = ["**/node_modules/**", "**/dist/**"];

export default defineConfig({
  test: {
    projects: [
      {
        // The workbench's modules import each other as `@wb/...`.
        resolve: { alias: { "@wb": fileURLToPath(new URL("./apps/workbench/src", import.meta.url)) } },
        test: {
          name: "unit",
          environment: "node",
          include: ["{apps,packages,verticals}/**/*.test.ts"],
          exclude: [...exclude, "packages/tooling/**"],
          setupFiles: ["./packages/providers/testing/src/no-agents.ts"],
        },
      },
      {
        test: {
          name: "lint",
          environment: "node",
          include: ["packages/tooling/**/*.test.ts"],
          exclude,
        },
      },
    ],
  },
});
