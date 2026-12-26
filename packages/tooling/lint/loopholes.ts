/**
 * Ways to switch the checks off that Oxlint cannot report itself: it obeys a disable comment even in a
 * file that breaks the rule against them, and it does not lint its own configuration. So these read the raw text.
 */
import { basename } from "node:path";
import { Schema } from "effect";
import { ALLOWED_EFFECT_APIS, COMPILER_OPTIONS, EFFECT_ERRORS, EXCEPTIONS, LINT_RULES, OFF_LINT_RULES, SCRIPTS } from "./pinned";

/** Written so that none of them matches this file. */
const SUPPRESSIONS = [
  { pattern: /\b(?:ox|es|ts)lint-(?:dis|en)able/, what: "a comment that turns a lint rule off" },
  { pattern: /\/\*\s*(?:ox|es)lint\s/, what: "a comment that configures the linter" },
  { pattern: /@ts-(?:ignore|nocheck|expect-error)/, what: "a comment that hides a type error" },
  { pattern: /@effect-(?:diagnostic[s]|expect-leakin[g]|leakable-servic[e])/, what: "a comment that changes Effect's diagnostics" },
] as const;

export const isCode = (path: string): boolean => /\.[cm]?[jt]sx?$/.test(path);

/** Comments that hide an error, anywhere in the text: in a string they would only be one copy away from working. */
export const checkSuppressions = (path: string, text: string): ReadonlyArray<string> =>
  text.split("\n").flatMap((line, index) =>
    SUPPRESSIONS.filter(({ pattern }) => pattern.test(line)).map(
      ({ what }) =>
        `${path}:${index + 1}: ${what} hides the problem. Fix the error it covers; in a test of types use expectTypeOf(...).`,
    ),
  );

const LINTER_CONFIG = /^(?:\.oxlintrc.*|\.oxlintignore|oxlint\.config\..*|\.eslintrc.*|\.eslintignore|eslint\.config\..*)$/;
const TYPESCRIPT_CONFIG = /^(?:ts|js)config.*\.json$/;
const KNOWN_CONFIGS = new Set([".oxlintrc.json", "tsconfig.json", "apps/workbench/tsconfig.json"]);

/** Files that would change what is checked, or give a type to something without the thing itself. */
export const checkFileNames = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.flatMap((path) => {
    if (/\.d\.[cm]?ts$/.test(path)) {
      return [`${path}: a declaration file is believed without a check. Write the types in a module, beside the code they describe.`];
    }
    const name = basename(path);
    if ((LINTER_CONFIG.test(name) || TYPESCRIPT_CONFIG.test(name)) && !KNOWN_CONFIGS.has(path)) {
      return [`${path}: another configuration can loosen the checks for its folder. Use the one at the root.`];
    }
    return [];
  });

/** Code that the type checker or the linter does not look at. */
export const checkCovered = (
  paths: ReadonlyArray<string>,
  typeChecked: ReadonlySet<string>,
  linted: ReadonlySet<string>,
): ReadonlyArray<string> =>
  paths.filter(isCode).flatMap((path) => [
    ...(typeChecked.has(path) ? [] : [`${path}: tsconfig.json does not include this file. Move it to a folder that is type-checked.`]),
    ...(linted.has(path)
      ? []
      : [`${path}: \`pnpm lint:oxlint\` does not read this file. It passes over what git ignores and over names that end in "min", as minified files do. Rename it, or move it to a folder that is linted.`]),
  ]);

const decodeOxlint = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      options: Schema.optionalKey(Schema.Struct({ typeAware: Schema.optionalKey(Schema.Boolean) })),
      rules: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
);
const KNOWN_KEYS = new Set(["$schema", "plugins", "options", "jsPlugins", "rules"]);
const decodeKeys = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));
const NEVER_ASSERT = JSON.stringify(["error", { assertionStyle: "never" }]);

const decodeExceptions = Schema.decodeUnknownSync(Schema.Tuple([Schema.Literal("error"), Schema.Record(Schema.String, Schema.Array(Schema.String))]));

/** What a rule's setting lists as exempt, under whichever name the rule gives the list. */
export const exceptionsOf = (setting: Schema.Json | undefined): ReadonlyArray<string> => Object.values(decodeExceptions(setting)[1]).flat();

/** `.oxlintrc.json` keeps every rule on, for every file. `ownRules` are the names plugin.mjs registers. */
export const checkOxlintConfig = (text: string, ownRules: ReadonlyArray<string>): ReadonlyArray<string> => {
  const { options, rules } = decodeOxlint(text);
  const failures = Object.keys(decodeKeys(text))
    .filter((key) => !KNOWN_KEYS.has(key))
    .map((key) => `.oxlintrc.json: "${key}" can turn rules off for some files. Fix those files instead.`);
  if (options?.typeAware !== true) {
    failures.push('.oxlintrc.json: the rules that find a hidden `any` need types. Keep options.typeAware set to true.');
  }
  for (const rule of [...LINT_RULES, ...ownRules.map((name) => `factorify/${name}`)]) {
    if (!(rule in rules)) failures.push(`.oxlintrc.json: ${rule} is missing. Put it back as "error".`);
  }
  for (const [rule, setting] of Object.entries(rules)) {
    // On its own "error" would still allow `as`.
    const wanted = rule === "typescript/consistent-type-assertions" ? NEVER_ASSERT : JSON.stringify("error");
    if (JSON.stringify(setting) === wanted) continue;
    if (setting === "off" && OFF_LINT_RULES.some((off) => off === rule)) continue;
    const most = EXCEPTIONS.get(rule);
    if (most !== undefined && Array.isArray(setting) && setting[0] === "error") {
      const listed = exceptionsOf(setting).length;
      if (listed > most) failures.push(`.oxlintrc.json: ${rule} lists ${listed} exceptions, more than the ${most} reviewed. Fix the new code instead.`);
      continue;
    }
    failures.push(`.oxlintrc.json: ${rule} is loosened. Set it to ${wanted} and fix what it reports.`);
  }
  return failures;
};

const decodeOptions = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ extends: Schema.optionalKey(Schema.Json), compilerOptions: Schema.Record(Schema.String, Schema.Json) })),
);
const decodeEffectPlugin = Schema.decodeUnknownSync(
  Schema.Tuple([
    Schema.Struct({
      diagnostics: Schema.Literal(true),
      diagnosticSeverity: Schema.Record(Schema.String, Schema.String),
      allowedExperimentalApis: Schema.optionalKey(Schema.Array(Schema.String)),
      allowedUnstableApis: Schema.optionalKey(Schema.Array(Schema.String)),
      // Either would let files off without a change to a severity.
      overrides: Schema.optionalKey(Schema.Never),
      ignoreEffectErrorsInTscExitCode: Schema.optionalKey(Schema.Literal(false)),
    }),
  ]),
);

/** Parts of `strict` that could be switched off one at a time. */
const PARTS_OF_STRICT = [
  "alwaysStrict",
  "noImplicitAny",
  "noImplicitThis",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
  "useUnknownInCatchVariables",
] as const;

/** A tsconfig keeps TypeScript as strict as it is, and the one at the root keeps Effect's diagnostics on. */
export const checkTsconfig = (path: string, text: string): ReadonlyArray<string> => {
  const { extends: base, compilerOptions } = decodeOptions(text);
  const isRoot = path === "tsconfig.json";
  const failures = Object.entries(COMPILER_OPTIONS)
    .filter(([name, value]) => (isRoot || name in compilerOptions) && compilerOptions[name] !== value)
    .map(([name, value]) => `${path}: ${name} must be ${JSON.stringify(value)}. Fix the code it complains about instead.`);
  for (const name of PARTS_OF_STRICT) {
    if (compilerOptions[name] === false) failures.push(`${path}: ${name} is part of strict. Remove it and fix the code.`);
  }
  if (compilerOptions["noCheck"] === true) failures.push(`${path}: with noCheck no type is checked. Remove it and fix the code.`);
  if (!isRoot) return failures;
  if (base !== undefined) failures.push(`${path}: nothing looks at what it extends. Write those settings in the file itself.`);
  const plugin = decodeEffectPlugin(compilerOptions["plugins"])[0];
  for (const name of new Set([...EFFECT_ERRORS, ...Object.keys(plugin.diagnosticSeverity)])) {
    if (plugin.diagnosticSeverity[name] !== "error") failures.push(`${path}: Effect's ${name} diagnostic must be "error". Fix what it reports instead.`);
  }
  for (const [name, reviewed] of [
    ["allowedExperimentalApis", ALLOWED_EFFECT_APIS.allowedExperimentalApis],
    ["allowedUnstableApis", ALLOWED_EFFECT_APIS.allowedUnstableApis],
  ] as const) {
    for (const api of plugin[name] ?? []) {
      if (!reviewed.some((known) => known === api)) failures.push(`${path}: ${name} may not list ${api}, which may still change. A person decides that, in pinned.ts.`);
    }
  }
  return failures;
};

const decodeScripts = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) })),
);

/** The commands CI runs, word for word: a flag is enough to ignore a rule. */
export const checkScripts = (text: string): ReadonlyArray<string> => {
  const { scripts } = decodeScripts(text);
  return Object.entries(SCRIPTS)
    .filter(([name, command]) => scripts[name] !== command)
    .map(([name, command]) => `package.json: "${name}" must be \`${command}\`, so that CI checks everything.`);
};

/** Splits a workflow's `jobs:` section into `{ name, body }` blocks by 2-space YAML indentation. */
const workflowJobs = (text: string): ReadonlyArray<{ readonly name: string; readonly body: string }> => {
  const jobsStart = text.search(/^jobs:\s*$/m);
  if (jobsStart === -1) return [];
  const lines = text.slice(jobsStart).split("\n").slice(1);
  const jobs: Array<{ name: string; lines: Array<string> }> = [];
  for (const line of lines) {
    if (/^\S/.test(line) && !line.startsWith("#")) break;
    const match = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (match?.[1] !== undefined) {
      jobs.push({ name: match[1], lines: [] });
    } else if (jobs.length > 0) {
      jobs[jobs.length - 1]?.lines.push(line);
    }
  }
  return jobs.map(({ name, lines: bodyLines }) => ({ name, body: bodyLines.join("\n") }));
};

/** Extracts each `- ...` step block within a single job body, stopping at the next step or less-indented key. */
const jobSteps = (body: string): ReadonlyArray<string> => {
  const stepsStart = body.search(/^    steps:\s*$/m);
  if (stepsStart === -1) return [];
  const lines = body.slice(stepsStart).split("\n").slice(1);
  const steps: Array<Array<string>> = [];
  for (const line of lines) {
    if (/^ *#/.test(line)) continue;
    if (/^ {0,4}\S/.test(line)) break;
    if (line.startsWith("      - ")) {
      steps.push([line.slice("      - ".length)]);
    } else if (steps.length > 0) {
      steps[steps.length - 1]?.push(line);
    }
  }
  return steps.map((stepLines) => stepLines.join("\n").trim());
};

/** True when a job runs `pnpm test --shard=${{ matrix.shard }}/N` and its matrix covers every shard 1..N. */
const hasCompleteTestShards = (body: string, steps: ReadonlyArray<string>): boolean => {
  const shardStep = steps.find((step) => /^run: pnpm test --shard=\$\{\{\s*matrix\.shard\s*\}\}\/(\d+)$/.test(step));
  if (shardStep === undefined) return false;
  const total = Number(/\/(\d+)$/.exec(shardStep)?.[1] ?? "0");
  if (!Number.isInteger(total) || total < 2) return false;
  const matrixMatch = /shard:\s*\[([^\]]+)\]/.exec(body);
  if (matrixMatch?.[1] === undefined) return false;
  const shards = matrixMatch[1]
    .split(",")
    .map((entry) => Number(entry.trim()))
    .filter((entry) => Number.isInteger(entry));
  return shards.length === total && Array.from({ length: total }, (_, index) => index + 1).every((n) => shards.includes(n));
};

/** CI runs each part of `pnpm check`, as a step that nothing else is said about (or complete test shards). */
export const checkCi = (path: string, text: string): ReadonlyArray<string> => {
  const jobs = workflowJobs(text);
  const selfHosted = jobs.filter(({ name }) => name.includes("self-hosted"));
  const hosted = jobs.filter(({ name }) => !name.includes("self-hosted"));
  const paths = selfHosted.length > 0 && hosted.length > 0 ? [selfHosted, hosted] : [jobs];
  const failures = new Set<string>();
  for (const group of paths) {
    const groupSteps = group.flatMap(({ body }) => jobSteps(body));
    for (const command of SCRIPTS.check.split(" && ")) {
      const covered =
        groupSteps.includes(`run: ${command}`) ||
        (command === "pnpm test" && group.some(({ body }) => hasCompleteTestShards(body, jobSteps(body))));
      if (!covered) {
        failures.add(`${path}: one of its steps must be \`${command}\`, with nothing beside it.`);
      }
    }
  }
  if (text.includes("continue-on-error")) {
    failures.add(`${path}: with continue-on-error a failure goes unseen. Remove it.`);
  }
  return [...failures];
};
