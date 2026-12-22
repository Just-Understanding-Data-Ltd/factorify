import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { repositoryRoot } from "./context.mjs";
import { checkDependencyCycles, checkOwnership, schemaTables } from "./project";
import { scanHardcodedSecrets } from "./secrets";

const root = repositoryRoot(process.cwd());

const packagesIn = async (directory: string): Promise<ReadonlyArray<string>> =>
  (await readdir(join(root, directory), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && existsSync(join(root, directory, entry.name, "package.json")))
    .map((entry) => `${directory}/${entry.name}`);

const domains = await packagesIn("packages/domains");
const tables = (
  await Promise.all(
    domains.map(async (domain) => {
      const path = `${domain}/src/schema.ts`;
      return existsSync(join(root, path)) ? schemaTables(path, await readFile(join(root, path), "utf8")) : [];
    }),
  )
).flat();

const decodeManifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.String, dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
  ),
);
const manifests = await Promise.all(
  [...(await packagesIn("packages")), ...(await packagesIn("packages/providers")), ...domains].map(async (directory) =>
    decodeManifest(await readFile(join(root, directory, "package.json"), "utf8")),
  ),
);

const failures = [
  ...checkOwnership(tables),
  ...checkDependencyCycles(Object.fromEntries(manifests.map(({ name, dependencies }) => [name, Object.keys(dependencies ?? {})]))),
  ...(await scanHardcodedSecrets(root)),
];

if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Project invariants OK: ${tables.length} tables, each declared once; no package cycles or hardcoded secrets.`);
}
