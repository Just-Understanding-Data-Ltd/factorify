import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { Schema } from "effect";
import { API, flattenDiagnosticMessage } from "typescript/sync";
import { repositoryRoot } from "./context.mjs";
import { checkCovered, checkFileNames, checkOxlintConfig, checkScripts, checkSuppressions, checkTsconfig, isCode } from "./loopholes";
import plugin from "./plugin.mjs";
import { checkDependencyCycles, checkOwnership, schemaTables } from "./project";
import { scanHardcodedSecrets } from "./secrets";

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
  [...(await packagesIn("packages")), ...(await packagesIn("packages/media")), ...(await packagesIn("packages/providers")), ...domains].map(async (directory) =>
    decodeManifest(await readFile(join(root, directory, "package.json"), "utf8")),
  ),
);

const read = (path: string) => readFile(join(root, path), "utf8");

/** What is committed, and what would be: git leaves out private verticals and build output. */
const files = spawnSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 })
  .stdout.split("\n")
  .filter((path) => path !== "" && existsSync(join(root, path)));
const program = typescript.parseConfigFile(join(root, "tsconfig.json"));
const typeChecked = new Set(program.fileNames.map((file) => relative(root, file).split(sep).join("/")));
const suppressions = await Promise.all(files.filter(isCode).map(async (path) => checkSuppressions(path, await read(path))));

const failures = [
  ...(files.length === 0 ? ["git lists no files, so nothing was checked. Run this in a checkout."] : []),
  ...program.errors.map((error) => `tsconfig.json: ${flattenDiagnosticMessage(error, "\n")}`),
  ...suppressions.flat(),
  ...checkFileNames(files),
  ...checkCovered(files, typeChecked),
  ...checkOxlintConfig(await read(".oxlintrc.json"), Object.keys(plugin.rules)),
  ...checkTsconfig("tsconfig.json", await read("tsconfig.json")),
  ...checkTsconfig("apps/workbench/tsconfig.json", await read("apps/workbench/tsconfig.json")),
  ...checkScripts(await read("package.json")),
  ...checkOwnership(tables),
  ...checkDependencyCycles(Object.fromEntries(manifests.map(({ name, dependencies }) => [name, Object.keys(dependencies ?? {})]))),
  ...(await scanHardcodedSecrets(root)),
];

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Project invariants OK: ${tables.length} tables, each declared once; no package cycles, hardcoded secrets or suppressed checks.`);
}
