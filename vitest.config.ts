import { defineConfig, type TestProjectConfiguration } from "vitest/config";

function parseRequestedProjects(argv: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--project" || arg === "-p") {
      const next = argv[index + 1];
      if (next) {
        for (const part of next.split(",")) {
          const trimmed = part.trim();
          if (trimmed.length > 0) names.add(trimmed);
        }
        index += 1;
      }
    } else if (arg?.startsWith("--project=")) {
      for (const part of arg.slice("--project=".length).split(",")) {
        const trimmed = part.trim();
        if (trimmed.length > 0) names.add(trimmed);
      }
    }
  }
  return names;
}

const requested = parseRequestedProjects(process.argv.slice(2));
const includeAll =
  process.env.VITEST_ALL_PROJECTS === "1" ||
  [...requested].some((pattern) => pattern.includes("*"));

function shouldInclude(name: string): boolean {
  return includeAll || requested.has(name);
}

const projects: TestProjectConfiguration[] = [
  {
    test: {
      name: "unit",
      environment: "node",
      include: [
        "{apps,packages,scripts}/**/*.test.ts",
        "{apps,packages,scripts}/**/*.test.tsx",
      ],
      exclude: [
        "apps/web/**",
        "packages/tooling/lint/**/*.test.ts",
        "**/*.integration.test.ts",
        "**/*.integration.test.tsx",
        "**/*.observability.test.ts",
        "**/*.build.test.ts",
        "**/*.native.test.ts",
        "**/*.hermetic.test.ts",
        "**/*.browser.test.ts",
        "**/node_modules/**",
      ],
    },
  },
  {
    test: {
      name: "lint",
      environment: "node",
      include: ["packages/tooling/lint/**/*.test.ts"],
    },
  },
  "./apps/web/vitest.config.ts",
];

if (shouldInclude("worker")) {
  projects.push("./vitest.integration.config.ts");
}

if (shouldInclude("hermetic")) {
  projects.push({
    test: {
      name: "hermetic",
      environment: "node",
      include: [
        "apps/native/src/**/*.hermetic.test.ts",
        "scripts/worktree/**/*.hermetic.test.ts",
      ],
      fileParallelism: false,
      testTimeout: 120_000,
      hookTimeout: 120_000,
    },
  });
}

if (shouldInclude("native")) {
  projects.push({
    test: {
      name: "native",
      environment: "node",
      include: ["apps/native/src/**/*.native.test.ts"],
      fileParallelism: false,
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  });
}

export default defineConfig({
  test: {
    projects,
  },
});
