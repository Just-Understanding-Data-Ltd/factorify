/**
 * Finding and importing plugin files. The control plane registers what they hold in its database and
 * a worker takes their workflows, so nothing here may pull in the SQLite store.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Option, Schema } from "effect";

/** A module namespace is always an object; what it exports is checked where it is used. */
const asModule = Schema.decodeUnknownPromise(Schema.ObjectKeyword);

export interface PluginFile {
  /** Where it came from, for messages: `verticals/<name>`. */
  readonly source: string;
  /** The file itself. */
  readonly entryFile: string;
  /** What the file exports as `plugin`, or by default; undefined when it exports neither. */
  readonly exported: object | undefined;
  /** Why the file could not be imported, when it could not. */
  readonly problem?: string;
}

const readManifest = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ version: Schema.String })));
/** The version of Effect that the code in this file gets, where it gets one. */
const effectOf = (file: string): string | undefined => {
  try {
    const text = readFileSync(createRequire(file).resolve("effect/package.json"), "utf8");
    return Option.getOrUndefined(readManifest(text))?.version;
  } catch {
    return undefined;
  }
};
export const effectVersion = effectOf(import.meta.url);

/** Why this plugin's Effect does not go with Factorify's. A vertical that has none of its own, or is linked to Factorify's, has the same one. */
const otherEffect = (entryFile: string): string | undefined => {
  const its = existsSync(entryFile) ? effectOf(realpathSync(entryFile)) : undefined;
  if (its === undefined || effectVersion === undefined) return undefined;
  const compatible = (version: string) => version.split(".").slice(0, 2).join(".");
  if (compatible(its) === compatible(effectVersion)) return undefined;
  return `it has effect ${its}, and Factorify has ${effectVersion}. Values and schemas of the one do not work in the other. Install effect ${effectVersion} where the vertical is`;
};

/**
 * Import one plugin. One that fails to import (a syntax error, a missing dependency) is answered with its problem,
 * so it cannot stop the others. `address` is where to import it from, when that is not simply its file.
 */
export const importPluginFile = ({ source, entryFile }: Pick<PluginFile, "source" | "entryFile">, address = pathToFileURL(entryFile).href): Effect.Effect<PluginFile> =>
  Effect.suspend(() => {
    const other = otherEffect(entryFile);
    if (other !== undefined) return Effect.fail(other);
    return Effect.tryPromise({ try: () => import(address).then(asModule), catch: (err) => (err instanceof Error ? err.message : String(err)) });
  }).pipe(
    Effect.mapError((why) => `Failed to load vertical plugin ${basename(source)}: ${why}`),
    Effect.match({
      onFailure: (problem): PluginFile => ({ source, entryFile, exported: undefined, problem }),
      onSuccess: (mod): PluginFile => {
        const exported = ("plugin" in mod ? mod.plugin : undefined) ?? ("default" in mod ? mod.default : undefined);
        return { source, entryFile, exported: typeof exported === "object" && exported !== null ? exported : undefined };
      },
    }),
  );

/** The folders in a folder, each with the plugin file in it, when it has one. */
const foldersIn = (verticalsDir: string): ReadonlyArray<Pick<PluginFile, "source"> & { readonly folder: string; readonly entryFile: string | undefined }> => {
  const absDir = resolve(verticalsDir);
  if (!existsSync(absDir)) return [];
  // A linked worktree links to the main checkout's private verticals instead of copying them.
  const entries = readdirSync(absDir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink());
  return entries.map(({ name }) => {
    const folder = join(absDir, name);
    return { source: `verticals/${name}`, folder, entryFile: [join(folder, "index.ts"), join(folder, "index.mjs")].find((p) => existsSync(p)) };
  });
};

/** Import every plugin in a folder: `<name>/index.ts` or `<name>/index.mjs`. */
export const importPluginFiles = (verticalsDir: string): Effect.Effect<ReadonlyArray<PluginFile>> =>
  Effect.suspend(() => Effect.forEach(foldersIn(verticalsDir).flatMap(({ source, entryFile }) => (entryFile ? [{ source, entryFile }] : [])), (file) => importPluginFile(file)));

const isOthers = (name: string): boolean => name.startsWith(".") || name === "node_modules";
/** Not of a folder that this process may not look into. */
const holdsTypeScript = (folder: string): boolean => {
  try {
    return readdirSync(folder, { withFileTypes: true }).some((e) => !isOthers(e.name) && (e.isDirectory() ? holdsTypeScript(join(folder, e.name)) : e.isFile() && e.name.endsWith(".ts")));
  } catch {
    return false;
  }
};

/** The folders with TypeScript that are no plugin, and what to say of each: it may be code that others share, or a slip. */
export const foldersWithoutPlugin = (verticalsDir: string): ReadonlyArray<Pick<PluginFile, "source"> & { readonly hint: string }> =>
  foldersIn(verticalsDir)
    .filter(({ folder, entryFile }) => entryFile === undefined && !isOthers(basename(folder)) && statSync(folder, { throwIfNoEntry: false })?.isDirectory() && holdsTypeScript(folder))
    .map(({ source }) => ({ source, hint: `${source} has no index.ts, so it is no vertical. That is fine for code that others share. A vertical exports its factories there: export default definePlugin({ id, factories })` }));

/**
 * A workflow is code; only its name and version are data. Earlier versions are for workers, as are the tools of a
 * supervisor: each run here says which version it carries out.
 */
const dataAlone = (key: string, value: object | string | number | boolean | null | undefined) =>
  key === "previousWorkflows" || key === "supervisorTools" || key === "supervisorBoundTools"
    ? undefined
    : key === "workflow" && value instanceof Object && "name" in value && "version" in value
      ? { name: value.name, version: value.version }
      : value;

/** What a vertical says as data, in JSON. It is all that the control plane has of it. */
export const definitionOf = (exported: object | undefined): string => JSON.stringify(exported ?? null, dataAlone);
