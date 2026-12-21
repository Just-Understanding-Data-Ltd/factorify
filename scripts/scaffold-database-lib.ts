import { assertNativeStopped } from "./native-runtime-lock";
import { readExecution, syncExecution } from "./setup-lib";
import { Option, Schema } from "effect";
import { causeCode } from "@tx-agent-kit/local-runtime/errors";
import {
  DatabaseProviderSchema,
  DatabaseSelectionSchema,
  type DatabaseProvider,
  type DatabaseSelection,
} from "@tx-agent-kit/local-runtime/state";
import {
  decodeResources,
  decodeSavedBindings,
  mapWranglerEnvironments,
  readWranglerConfig,
  Resources,
  setKeys,
  type JsonObject,
} from "./wrangler-config";
import {
  access,
  readFile,
  writeFile,
  mkdir,
  rename,
  rm,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { lock } from "proper-lockfile";
export type { DatabaseProvider, DatabaseSelection };
export const isDatabaseProvider = Schema.is(DatabaseProviderSchema);
const decodeDatabaseSelection = Schema.decodeOption(
  Schema.fromJsonString(DatabaseSelectionSchema),
);
export type RuntimeModule = "driver" | "schema";
const runtimeModules: readonly RuntimeModule[] = ["driver", "schema"];

export interface ScaffoldDatabaseArgs {
  readonly choice: string | undefined;
  readonly noGenerate: boolean;
}

export function parseScaffoldDatabaseArgs(
  argv: readonly string[],
): ScaffoldDatabaseArgs {
  let noGenerate = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === "--no-generate") {
      noGenerate = true;
    } else if (arg.startsWith("--")) {
      throw new Error(
        `Unknown option: ${arg}. Usage: pnpm scaffold:database [d1|postgres|status] [--no-generate]`,
      );
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 1) {
    throw new Error(
      "Usage: pnpm scaffold:database [d1|postgres|status] [--no-generate]",
    );
  }
  return {
    choice: positional[0],
    noGenerate,
  };
}

export function runtimeSelectorSource(
  provider: DatabaseProvider,
  module: RuntimeModule,
): string {
  return `export * from "./providers/${provider}/${module}.js";\n`;
}

export async function readDatabaseSelection(
  root: string,
): Promise<DatabaseSelection> {
  const value = decodeDatabaseSelection(
    await readFile(join(root, "database.config.json"), "utf8"),
  );
  if (
    Option.isNone(value) ||
    (value.value.decision !== null && value.value.decision !== value.value.provider)
  )
    throw new Error(
      "Invalid database selection or conflicting decision in database.config.json",
    );
  return value.value;
}
export async function scaffoldDatabase(
  root: string,
  provider: string,
  recordDecision = true,
  afterSwitch?: () => Promise<void>,
) {
  if (!isDatabaseProvider(provider)) throw new Error("Expected d1 or postgres");
  const state = join(root, "state");
  await mkdir(state, { recursive: true });
  let release: () => Promise<void>;
  try {
    release = await lock(state, { realpath: false, retries: 0 });
  } catch {
    throw new Error(
      "Stop this worktree's development runtime and CLI processes before switching databases",
    );
  }
  try {
    await assertNativeStopped(root);
    for (const path of [
      "state/runtime.json",
      "state/d1.lock",
      "state/postgres.lock",
    ]) {
      try {
        await access(join(root, path));
      } catch {
        continue;
      }
      throw new Error(
        "Stop this worktree's development runtime before switching databases",
      );
    }
    const updates = new Map<string, string>();
    const put = (path: string, text: string) => updates.set(path, text);
    const previousSelection = await readDatabaseSelection(root);
    for (const name of runtimeModules) {
      try {
        const active = await readFile(
          join(root, `packages/runtime/src/${name}.ts`),
          "utf8",
        );
        const expected = runtimeSelectorSource(
          previousSelection.provider,
          name,
        );
        if (active !== expected)
          throw new Error(
            `Preserve customisations in packages/runtime/src/providers/${previousSelection.provider}/${name}.ts before switching; generated runtime selector differs from expected re-export`,
          );
      } catch (error) {
        if (causeCode(error) !== "ENOENT") throw error;
      }
      try {
        await access(
          join(root, `packages/runtime/src/providers/${provider}/${name}.ts`),
        );
      } catch {
        throw new Error(
          `Missing compiled database provider module: packages/runtime/src/providers/${provider}/${name}.ts`,
        );
      }
      put(
        `packages/runtime/src/${name}.ts`,
        runtimeSelectorSource(provider, name),
      );
    }
    // Preserve IDs for both providers and all Wrangler environments across repeated switches.
    const savedPath = "database/bindings.json";
    const saved: Record<string, Record<string, Resources>> = {};
    try {
      const text = await readFile(join(root, savedPath), "utf8");
      for (const [app, environments] of Object.entries(decodeSavedBindings(text)))
        saved[app] = { ...environments };
    } catch (error) {
      if (causeCode(error) !== "ENOENT") throw error;
    }
    for (const app of ["api", "worker"]) {
      const path = `apps/${app}/wrangler.jsonc`;
      const savedForApp = (saved[app] ??= {});
      const config = mapWranglerEnvironments(
        await readWranglerConfig(join(root, path)),
        (environment, settings): JsonObject => {
          const current = decodeResources(settings);
          const ids: Resources = {
            ...savedForApp[environment],
            ...(current.d1_databases ? { d1_databases: current.d1_databases } : {}),
            ...(current.hyperdrive ? { hyperdrive: current.hyperdrive } : {}),
          };
          savedForApp[environment] = ids;
          if (provider === "postgres")
            return setKeys(settings, {
              hyperdrive:
                ids.hyperdrive ??
                ["CONTROL_DB", "SHARD_0", "SHARD_1"].map((binding, index) => ({
                  binding,
                  id: String(index + 1).padStart(32, "0"),
                })),
              d1_databases: undefined,
            });
          if (!ids.d1_databases)
            throw new Error(`No saved D1 bindings for ${app}/${environment}`);
          return setKeys(settings, {
            d1_databases: ids.d1_databases,
            hyperdrive: undefined,
          });
        },
      );
      put(path, JSON.stringify(config, null, 2) + "\n");
    }
    put(savedPath, JSON.stringify(saved, null, 2) + "\n");
    const selection: DatabaseSelection = {
      provider,
      decision: recordDecision ? provider : null,
    };
    put("database.config.json", JSON.stringify(selection, null, 2) + "\n");
    const agents = await readFile(join(root, "AGENTS.md"), "utf8");
    const block = `<!-- database:decision:start -->\nDatabase implementation: ${provider}.\nUser decision: ${selection.decision ?? "undecided"}.\n<!-- database:decision:end -->`;
    if (!agents.includes("<!-- database:decision:start -->"))
      throw new Error("Missing database decision block in AGENTS.md");
    put(
      "AGENTS.md",
      agents.replace(
        /<!-- database:decision:start -->[\s\S]*?<!-- database:decision:end -->/,
        block,
      ),
    );
    // Stage every write before mutation. Roll back completed writes on any filesystem failure.
    const originals = new Map<string, string | undefined>();
    const staged: string[] = [],
      committed: string[] = [];
    try {
      for (const [path, text] of updates) {
        const target = join(root, path);
        await mkdir(dirname(target), { recursive: true });
        try {
          originals.set(path, await readFile(target, "utf8"));
        } catch (error) {
          if (causeCode(error) !== "ENOENT") throw error;
          originals.set(path, undefined);
        }
        await writeFile(target + ".database-next", text, { flag: "wx" });
        staged.push(path);
      }
      for (const path of staged) {
        await rename(join(root, path + ".database-next"), join(root, path));
        committed.push(path);
      }
    } catch (error) {
      for (const path of committed.reverse()) {
        const original = originals.get(path);
        if (original === undefined) await rm(join(root, path), { force: true });
        else await writeFile(join(root, path), original);
      }
      throw error;
    } finally {
      await Promise.all(
        staged.map((path) =>
          rm(join(root, path + ".database-next"), { force: true }),
        ),
      );
    }
    if (
      await readFile(join(root, "execution.config.json"), "utf8").catch(
        () => "",
      )
    )
      await syncExecution(root, await readExecution(root), provider);
    await afterSwitch?.();
  } finally {
    await release();
  }
}
