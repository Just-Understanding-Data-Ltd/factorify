import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { checkCi, checkCovered, checkFileNames, checkOxlintConfig, checkScripts, checkSuppressions, checkTsconfig } from "./loopholes";
import plugin from "./plugin.mjs";

const root = resolve(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const decodeObject = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));
const ownRules = Object.keys(plugin.rules);
const CI = ".github/workflows/quality.yml";

// Joined here, so that this file does not hold the comments it is about.
const comment = (...parts: ReadonlyArray<string>) => parts.join("");
const COMMENTS = [
  comment("/* oxlint-", "disable */"),
  comment("/* eslint-", "disable no-console */"),
  comment("// oxlint-", "disable-next-line typescript/no-explicit-any -- a reason"),
  comment("call(); // eslint-", "disable-line"),
  comment("/* eslint-", "enable */"),
  comment("/* eslint", " no-console: off */"),
  comment("// @ts-", "ignore"),
  comment("// @ts-", "nocheck"),
  comment("// @ts-", "expect-error the reason"),
  comment("{/* @ts-", "expect-error */}"),
  comment("// @effect-", "diagnostics-next-line floatingEffect:off"),
  comment("/** @effect-", "diagnostics *:off */"),
  comment("/** @effect-", "expect-leaking Files */"),
  comment("/** @effect-", "leakable-service */"),
];

it.each(COMMENTS)("reports %s, with its line", (line) => {
  const failures = checkSuppressions("a.ts", `const a = 1;\n${line}\nconst b = 2;`);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatch(/^a\.ts:2: a comment .* Fix the error/);
});

it("leaves ordinary comments alone", () => {
  expect(checkSuppressions("a.mjs", "// @ts-check\n// eslint would disable this\n/** @type {string} */\n")).toEqual([]);
});

// Oxlint obeys these comments even for a rule that forbids them, which is why the raw text is read.
it("reads what Oxlint cannot report", () => {
  const dir = mkdtempSync(join(tmpdir(), "suppressed-"));
  try {
    const file = join(dir, "a.ts");
    const text = `${COMMENTS[0]}\nexport const a = (b: any) => b;\n`;
    writeFileSync(file, text);
    writeFileSync(join(dir, ".oxlintrc.json"), JSON.stringify({ rules: { "typescript/no-explicit-any": "error" } }));
    expect(spawnSync(join(root, "node_modules/.bin/oxlint"), [file], { cwd: dir, encoding: "utf8" }).status).toBe(0);
    expect(checkSuppressions("a.ts", text)).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reports declaration files and further configurations", () => {
  expect(checkFileNames([".oxlintrc.json", "tsconfig.json", "apps/workbench/tsconfig.json", "packages/sdk/src/step.ts", "packages/x/tsconfig.md"])).toEqual([]);
  for (const path of ["packages/a/globals.d.ts", "a.d.mts", "packages/a/.oxlintrc.json", ".eslintignore", "oxlint.config.ts", "packages/a/tsconfig.json", "tsconfig.loose.json", "jsconfig.json"]) {
    expect(checkFileNames([path]), path).toHaveLength(1);
  }
});

it("reports code that is not type-checked or not linted", () => {
  const typeChecked = new Set(["packages/a/index.ts", "packages/a/per-min.ts"]);
  const linted = new Set(["packages/a/index.ts", "packages/a/b.mjs"]);
  expect(checkCovered(["packages/a/index.ts", "README.md"], typeChecked, linted)).toEqual([]);
  expect(checkCovered(["packages/a/b.mjs"], typeChecked, linted)).toEqual([expect.stringContaining("tsconfig.json does not include this file")]);
  expect(checkCovered(["packages/a/per-min.ts"], typeChecked, linted)).toEqual([expect.stringContaining("does not read this file")]);
});

it("accepts the repository's own configuration", () => {
  expect(checkOxlintConfig(read(".oxlintrc.json"), ownRules)).toEqual([]);
  expect(checkTsconfig("tsconfig.json", read("tsconfig.json"))).toEqual([]);
  expect(checkTsconfig("apps/workbench/tsconfig.json", read("apps/workbench/tsconfig.json"))).toEqual([]);
  expect(checkScripts(read("package.json"))).toEqual([]);
  expect(checkCi(CI, read(CI))).toEqual([]);
});

it("reports a rule that is lowered, given options, removed, or turned off for some files", () => {
  const config = decodeObject(read(".oxlintrc.json"));
  const rules = Schema.decodeUnknownSync(Schema.JsonObject)(config["rules"]);
  const withRules = (changed: Schema.JsonObject) => checkOxlintConfig(JSON.stringify({ ...config, rules: { ...rules, ...changed } }), ownRules);
  const { "typescript/no-explicit-any": _removed, ...without } = rules;
  expect(withRules({ "factorify/effect-core": "warn" })).toHaveLength(1);
  expect(withRules({ "typescript/no-explicit-any": ["error", { ignoreRestArgs: true }] })).toHaveLength(1);
  expect(withRules({ "typescript/consistent-type-assertions": "error" })).toHaveLength(1);
  expect(withRules({ "eslint/max-depth": ["error", 5] })).toHaveLength(1);
  expect(withRules({ "eslint/max-params": ["error", 6] })).toHaveLength(1);
  expect(withRules({ "eslint/no-debugger": "off" })).toHaveLength(1);
  expect(withRules({ "factorify/no-overloads": ["error", { reviewed: ["a.ts#a", "b.ts#b", "c.ts#c"] }] })[0]).toContain("more than the 2 reviewed");
  expect(checkOxlintConfig(JSON.stringify({ ...config, rules: without }), ownRules)[0]).toContain("no-explicit-any is missing");
  expect(checkOxlintConfig(read(".oxlintrc.json"), [...ownRules, "new-rule"])[0]).toContain("factorify/new-rule is missing");
  for (const key of ["overrides", "ignorePatterns", "extends", "categories"]) {
    expect(checkOxlintConfig(JSON.stringify({ ...config, [key]: [] }), ownRules), key).toHaveLength(1);
  }
  expect(checkOxlintConfig(JSON.stringify({ ...config, options: {} }), ownRules)[0]).toContain("typeAware");
});

it("reports a looser TypeScript or Effect setting", () => {
  const text = read("tsconfig.json");
  const loosened = (from: string, to: string) => {
    expect(text).toContain(from);
    return checkTsconfig("tsconfig.json", text.replace(from, to));
  };
  expect(loosened('"strict": true', '"strict": false')).toHaveLength(1);
  expect(loosened('"checkJs": true,', "")).toHaveLength(1);
  expect(loosened('"strict": true', '"strict": true, "noImplicitAny": false')).toHaveLength(1);
  expect(loosened('"strict": true', '"strict": true, "noCheck": true')).toHaveLength(1);
  expect(loosened('"compilerOptions": {', '"extends": "./loose.json", "compilerOptions": {')).toEqual([expect.stringContaining("extends")]);
  expect(loosened('"floatingEffect": "error"', '"floatingEffect": "warning"')).toHaveLength(1);
  expect(loosened('"floatingEffect": "error",', "")).toHaveLength(1);
  // Another one in its place does not make up for it.
  expect(loosened('"runEffectInsideEffect": "error"', '"manualMetricTapToTrack": "error"')).toEqual([expect.stringContaining("runEffectInsideEffect")]);
  expect(loosened('"floatingEffect": "error"', '"floatingEffect": "error", "globalDate": "off"')).toEqual([expect.stringContaining("globalDate")]);
  expect(loosened('"effect/ui"', '"effect/ui", "effect/sql"')).toEqual([expect.stringContaining("allowedExperimentalApis may not list effect/sql")]);
  expect(loosened('"effect/workflow"', '"effect/workflow", "effect"')).toEqual([expect.stringContaining("allowedUnstableApis may not list effect,")]);
  expect(() => loosened('"diagnostics": true', '"diagnostics": true, "overrides": []')).toThrow("overrides");
  expect(() => loosened('"diagnostics": true', '"diagnostics": true, "ignoreEffectErrorsInTscExitCode": true')).toThrow("ignoreEffectErrorsInTscExitCode");
  expect(checkTsconfig("apps/workbench/tsconfig.json", '{ "compilerOptions": { "strict": false, "strictNullChecks": false } }')).toHaveLength(2);
});

it("reports a command that checks less", () => {
  const loosened = read("package.json").replace(" --deny-warnings", " -A all");
  expect(checkScripts(loosened)).toEqual([expect.stringContaining('"lint:oxlint" must be')]);
});

it("reports a CI that checks less", () => {
  const text = read(CI);
  const loosened = (from: string, to: string) => {
    expect(text).toContain(from);
    return checkCi(CI, text.replace(from, to));
  };
  expect(loosened("run: pnpm lint", "run: pnpm lint:oxlint")).toEqual([expect.stringContaining("`pnpm lint`")]);
  expect(loosened("run: pnpm lint", "run: pnpm lint || true")).toHaveLength(1);
  expect(loosened("run: pnpm test", "run: pnpm test:quick")).toHaveLength(1);
  expect(loosened("      - run: pnpm type-check\n", "")).toEqual([expect.stringContaining("`pnpm type-check`")]);
  expect(loosened("run: pnpm lint", "run: pnpm lint\n        if: false")).toHaveLength(1);
  expect(loosened("    timeout-minutes: 20", "    continue-on-error: true")).toEqual([expect.stringContaining("continue-on-error")]);
  expect(loosened("shard: [1, 2, 3, 4, 5, 6]", "shard: [1, 2, 3, 4, 5]")).toEqual([expect.stringContaining("`pnpm test`")]);
});
