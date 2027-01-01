import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { Schema } from "effect";
import { API, flattenDiagnosticMessage } from "typescript/sync";
import { analyzeSourceFiles } from "./code-quality-audit";
import { repositoryRoot } from "./context.mjs";
import { checkCi, checkCovered, checkFileNames, checkOxlintConfig, checkScripts, checkSuppressions, checkTsconfig, isCode } from "./loopholes";
import { SCRIPTS } from "./pinned";
import plugin from "./plugin.mjs";
import { checkDependencyCycles, checkDomainNames, checkInvariants, checkLinks, checkOwnership, checkRowBuilders, schemaTables } from "./project";
import { checkFileCycles, checkQualityRatchet, parseQualityBaseline } from "./quality-ratchet";
import { checkFileForHardcodedSecrets, isScanned } from "./secrets";

const root = repositoryRoot(process.cwd());
/** Starts the compiler as a process, which ends with this script. */
using typescript = new API({ cwd: root });

const packagesIn = async (directory: string): Promise<ReadonlyArray<string>> =>
  (await readdir(join(root, directory), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && existsSync(join(root, directory, entry.name, "package.json")))
    .map((entry) => `${directory}/${entry.name}`);

const domains = await packagesIn("packages/domains");
const tables = (
  await Promise.all(
    domains.map(async (domain) => {
      const path = `${domain}/src/schema.ts`;
      return existsSync(join(root, path)) ? schemaTables(typescript, path, await readFile(join(root, path), "utf8")) : [];
    }),
  )
).flat();

const decodeManifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.String, dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
  ),
);
const manifests = await Promise.all(
  [...(await packagesIn("packages")), ...(await packagesIn("packages/media")), ...(await packagesIn("packages/providers")), ...domains].map(async (directory) => ({
    directory,
    ...decodeManifest(await readFile(join(root, directory, "package.json"), "utf8")),
  })),
);

const read = (path: string) => readFile(join(root, path), "utf8");
const CI = ".github/workflows/quality.yml";

/** What is committed, and what would be: git leaves out private verticals and build output. */
const files = spawnSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 })
  .stdout.split("\n")
  .filter((path) => path !== "" && existsSync(join(root, path)));
const program = typescript.parseConfigFile(join(root, "tsconfig.json"));
const typeChecked = new Set(program.fileNames.map((file) => relative(root, file).split(sep).join("/")));
/** What Oxlint itself says that it reads. */
const linted = new Set(
  spawnSync(join(root, "node_modules/.bin/oxlint"), [...SCRIPTS["lint:oxlint"].split(" ").slice(1), "--debug=files"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n"),
);
const readAll = (paths: ReadonlyArray<string>) => Promise.all(paths.map(async (path) => ({ path, text: await read(path) })));
const code = await readAll(files.filter(isCode));
const secrets = await Promise.all(files.filter(isScanned).map(async (path) => checkFileForHardcodedSecrets(path, await read(path))));
const quality = analyzeSourceFiles(typescript, root, files);
const qualityBaseline = parseQualityBaseline(await readFile(join(import.meta.dirname, "quality-baseline.json"), "utf8"));

const failures = [
  ...(files.length === 0 ? ["git lists no files, so nothing was checked. Run this in a checkout."] : []),
  ...program.errors.map((error) => `tsconfig.json: ${flattenDiagnosticMessage(error, "\n")}`),
  ...code.flatMap(({ path, text }) => checkSuppressions(path, text)),
  ...checkFileNames(files),
  ...checkCovered(files, typeChecked, linted),
  ...checkOxlintConfig(await read(".oxlintrc.json"), Object.keys(plugin.rules)),
  ...checkTsconfig("tsconfig.json", await read("tsconfig.json")),
  ...checkTsconfig("apps/workbench/tsconfig.json", await read("apps/workbench/tsconfig.json")),
  ...checkScripts(await read("package.json")),
  ...checkCi(CI, await read(CI)),
  ...checkOwnership(tables),
  ...checkRowBuilders(tables, code),
  ...checkDomainNames(manifests.filter(({ directory }) => domains.includes(directory))),
  ...checkDependencyCycles(Object.fromEntries(manifests.map(({ name, dependencies }) => [name, Object.keys(dependencies ?? {})]))),
  ...checkFileCycles(quality.cycles),
  ...checkQualityRatchet(quality.files, qualityBaseline),
  ...secrets.flat(),
  ...checkLinks(await readAll(files.filter((path) => path.endsWith(".md"))), files),
  ...checkInvariants(await readAll(files.filter((path) => /^docs\/tx\/design\/.+\.yml$/.test(path))), code),
];

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Project invariants OK: ${tables.length} tables, each declared once; no package or file cycles, hardcoded secrets, suppressed checks, quality regressions or unproven rules.`);
}
