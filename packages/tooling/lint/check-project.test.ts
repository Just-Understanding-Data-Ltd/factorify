import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");
const CONFIGURATION = ["package.json", "pnpm-workspace.yaml", "tsconfig.json", ".oxlintrc.json", "apps/workbench/tsconfig.json", ".github/workflows/quality.yml"];

/** Runs the script as `pnpm lint:project` does, in a checkout with this repository's configuration and one module. */
const check = (path: string, text: string) => {
  const dir = mkdtempSync(join(tmpdir(), "check-project-"));
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  };
  try {
    for (const file of CONFIGURATION) cpSync(join(root, file), join(dir, file));
    for (const folder of ["packages/domains", "packages/media", "packages/providers"]) mkdirSync(join(dir, folder), { recursive: true });
    for (const link of ["node_modules", "packages/tooling"]) symlinkSync(join(root, link), join(dir, link));
    write(".gitignore", "node_modules\n");
    write(path, text);
    spawnSync("git", ["init", "-q"], { cwd: dir });
    const { status, stderr } = spawnSync(join(root, "node_modules/.bin/tsx"), [join(root, "packages/tooling/lint/check-project.ts")], { cwd: dir, encoding: "utf8" });
    return { status, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

it("ends with a failure when something is wrong, and only then", () => {
  expect(check("packages/a/index.ts", "export const a = 1;\n")).toEqual({ status: 0, stderr: "" });
  // Joined here, so that this file does not hold the comment it is about.
  const hidden = check("packages/a/index.ts", `// @ts-${"ignore"}\nexport const a = 1;\n`);
  expect(hidden.stderr).toContain("packages/a/index.ts:1: a comment that hides a type error");
  expect(hidden.status).toBe(1);
}, 30_000);

// Oxlint passes over minified files, which it knows by their name alone.
it("reports a module that Oxlint takes for a minified one", () => {
  const { status, stderr } = check("packages/a/requests-per-min.ts", "export const a = 1;\n");
  expect(stderr).toContain("packages/a/requests-per-min.ts: `pnpm lint:oxlint` does not read this file");
  expect(status).toBe(1);
}, 30_000);
