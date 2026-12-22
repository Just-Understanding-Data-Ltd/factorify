import { defineConfig } from "vitest/config";

const exclude = ["**/node_modules/**", "**/dist/**"];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["{apps,packages,verticals}/**/*.test.ts"],
          exclude: [...exclude, "packages/tooling/**"],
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
