import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Schema } from "effect";
import { isStringLiteral } from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import { afterAll, expect, it } from "vitest";
import { BROWSER_ENTRIES } from "./rules/import-boundaries.mjs";

const root = resolve(import.meta.dirname, "../../..");
const typescript = new API({ cwd: root });
afterAll(() => typescript.close());

const decodeManifest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String, exports: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) })),
);

/** Every public entry of our packages, such as `@factorify/sdk/review`, with the file behind it. */
const entries = new Map(
  globSync(["packages/*/package.json", "packages/*/*/package.json"], { cwd: root }).flatMap((path) => {
    const { name, exports = {} } = decodeManifest(readFileSync(join(root, path), "utf8"));
    return Object.entries(exports).map(([entry, file]): [string, string] => [name + entry.slice(1), join(root, dirname(path), file)]);
  }),
);

/** What a file imports when it runs, so without its types. */
const importsOf = (file: string): ReadonlyArray<string> => {
  const { outputText } = typescript.transpileModuleFromFile(file, { compilerOptions: { module: ModuleKind.ESNext, verbatimModuleSyntax: true } });
  using parsed = typescript.createSourceFile(`${file}.js`, outputText);
  return parsed.sourceFile.imports.flatMap((name) => (isStringLiteral(name) ? [name.text] : []));
};

/** What a file runs with: our own files, and the packages that are not ours. */
const reachedFrom = (start: string) => {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const specifier of importsOf(file)) {
      const target = specifier.startsWith(".") ? [`${specifier}.ts`, specifier].map((path) => resolve(dirname(file), path)).find(existsSync) : entries.get(specifier);
      if (target !== undefined) visit(target);
      else packages.add(specifier);
    }
  };
  visit(start);
  return { files: [...files].map((file) => relative(root, file)), packages: [...packages] };
};

// A CLI or a browser that imports one of these must not pull in Node, the database or a use case.
it.each([...BROWSER_ENTRIES, ...[...entries.keys()].filter((entry) => /^@domains\/[^/]+\/api$/.test(entry))])("%s runs in a browser", (entry) => {
  const { files, packages } = reachedFrom(entries.get(entry) ?? entry);
  expect(packages.filter((name) => !/^effect(?:\/ui(?:\/.+)?)?$/.test(name))).toEqual([]);
  expect(files.filter((file) => /\/db\/|\/use-cases?(?:\/|\.ts$)|sqlite/.test(file))).toEqual([]);
});
