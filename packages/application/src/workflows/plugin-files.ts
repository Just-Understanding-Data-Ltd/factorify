/**
 * Finding and importing plugin files. The control plane registers what they hold in its database and
 * a worker takes their workflows, so nothing here may pull in the SQLite store.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Schema } from "effect";

/** A module namespace is always an object; what it exports is checked where it is used. */
const asModule = Schema.decodeUnknownPromise(Schema.ObjectKeyword);

export interface PluginFile {
  /** Where it came from, for messages: `verticals/<name>`. */
  readonly source: string;
  /** What the file exports as `plugin`, or by default; undefined when it exports neither. */
  readonly exported: object | undefined;
  /** Why the file could not be imported, when it could not. */
  readonly problem?: string;
}

/**
 * Import every plugin in a folder: `<name>/index.ts` or `<name>/index.mjs`. One that fails to import
 * (a syntax error, a missing dependency) is answered with its problem, so it cannot stop the others.
 */
export const importPluginFiles = (verticalsDir: string): Effect.Effect<ReadonlyArray<PluginFile>> =>
  Effect.gen(function* () {
    const absDir = resolve(verticalsDir);
    if (!existsSync(absDir)) return [];
    // A linked worktree links to the main checkout's private verticals instead of copying them.
    const entries = readdirSync(absDir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink());
    const files: Array<PluginFile> = [];
    for (const { name } of entries) {
      const entryFile = [join(absDir, name, "index.ts"), join(absDir, name, "index.mjs")].find((p) => existsSync(p));
      if (!entryFile) continue;
      const source = `verticals/${name}`;
      files.push(
        yield* Effect.tryPromise({
          try: () => import(pathToFileURL(entryFile).href).then(asModule),
          catch: (err) => `Failed to load vertical plugin ${name}: ${err instanceof Error ? err.message : String(err)}`,
        }).pipe(
          Effect.match({
            onFailure: (problem): PluginFile => ({ source, exported: undefined, problem }),
            onSuccess: (mod): PluginFile => {
              const exported = ("plugin" in mod ? mod.plugin : undefined) ?? ("default" in mod ? mod.default : undefined);
              return { source, exported: typeof exported === "object" && exported !== null ? exported : undefined };
            },
          }),
        ),
      );
    }
    return files;
  });
