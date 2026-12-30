/** The code of the factories that an agent looks after: where it is, whether it can be used as it is now, and using it. */
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { definitionOf, importPluginFile, type PluginFile } from "@factorify/application/control-plane/worker";
import { buildSanitizedOAuthEnv, quickCommand, runProcess } from "@factorify/provider-core/node";
import type { AnyWorkflow, BoundAgentTools, Tool } from "@factorify/sdk";
import { workflowKey } from "@factorify/sdk/protocol";
import { Effect, Option, Schema } from "effect";
import { programEnvironment } from "../machine-share";
import { freshAddress } from "./fresh-import";
import { putBackUnloaded } from "./unloaded";

/** A factory that an agent looks after, and whose code this machine has. */
export interface SupervisedFactory {
  readonly id: string;
  /** Where its code is, and that agent works. */
  readonly folder: string;
  /** The agent's own tools, as the code in use has them. */
  readonly tools: () => ReadonlyArray<Tool>;
  /** The agent's own `effect/ai` toolkit, as the code in use has it. */
  readonly boundTools?: () => BoundAgentTools | undefined;
  /** Fails with why the code cannot be used as it is in the folder now. */
  readonly check: Effect.Effect<void, string>;
  /** Import the code as it is in the folder now, or fail with why that does not work. */
  readonly load: Effect.Effect<LoadedCode, string>;
}

interface LoadedCode {
  readonly workflows: ReadonlyArray<AnyWorkflow>;
  /** From now on `tools` answers with those of this code. */
  readonly use: () => void;
}

/** What check-program.ts prints: the last line, as the code may print something of its own. */
export const CheckAnswer = Schema.fromJsonString(Schema.Struct({ problem: Schema.optionalKey(Schema.String), definition: Schema.String }));
const decodeAnswer = Schema.decodeOption(CheckAnswer);
const CHECK_PROGRAM = fileURLToPath(new URL("./check-program.ts", import.meta.url));
const CHECK_MINUTES = 5;
const MAX_PRINTED = 16 * 1024 * 1024;

const FACTORIFY = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
/** What the programs that work on the code are given of this process's environment, which leaves its secrets out. */
export const environment = () => buildSanitizedOAuthEnv(programEnvironment(false));

/**
 * The checkout that holds a vertical, because what the vertical imports may be anywhere in it. The vertical's own
 * folder when it is in none, or only stands in a checkout of Factorify's.
 */
const folderOf = (vertical: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const git = (...args: ReadonlyArray<string>) => quickCommand("git", ["-C", vertical, ...args], environment());
    const { code, stdout } = yield* git("rev-parse", "--show-toplevel");
    const root = stdout.trimEnd();
    if (code !== 0 || root === FACTORIFY) return vertical;
    const isIgnored = (yield* git("check-ignore", "--quiet", vertical)).code === 0;
    return isIgnored ? vertical : root;
  });

/**
 * The same files, without what supervisors had changed and not loaded when their worker ended, where one that does not
 * load does so then. The problems say what was put back.
 */
export const withoutHalfChanges = (found: ReadonlyArray<PluginFile>): Effect.Effect<{ readonly files: ReadonlyArray<PluginFile>; readonly problems: ReadonlyArray<string> }> =>
  Effect.gen(function* () {
    const files = [...found];
    const problems: Array<string> = [];
    const broken = yield* Effect.forEach(found.filter(({ problem }) => problem !== undefined), (file) => {
      const entryFile = realpathSync(file.entryFile);
      return Effect.map(folderOf(dirname(entryFile)), (folder) => ({ file, entryFile, folder }));
    });
    for (const folder of new Set(broken.map((each) => each.folder))) {
      const putBack = putBackUnloaded(folder);
      // Also when there was nothing to put back: another worker that started at the same time may just have done it.
      const again = yield* Effect.forEach(broken.filter((each) => each.folder === folder), ({ file, entryFile }) =>
        Effect.map(importPluginFile({ source: file.source, entryFile }, freshAddress(entryFile, folder)), (now) => ({ file, now: { ...now, entryFile: file.entryFile } })),
      );
      const mended = again.filter(({ now }) => now.problem === undefined);
      if (mended.length === 0) {
        putBack?.undo();
        continue;
      }
      putBack?.keep();
      for (const { file, now } of mended) {
        files[files.indexOf(file)] = now;
        if (putBack) problems.push(`${file.problem}. That was a change its supervisor had not finished, so these files were put back as they were before it: ${putBack.files.join(", ")}. It loads now`);
      }
    }
    return { files, problems };
  });

const Item = Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [Schema.Record(Schema.String, Schema.Json)]);
const Definition = Schema.fromJsonString(Schema.Struct({ factories: Schema.Array(Item), rubrics: Schema.Array(Item), arms: Schema.Array(Item) }));
const decodeDefinition = Schema.decodeOption(Definition);
const KINDS = [["factories", "factory"], ["rubrics", "rubric"], ["arms", "arm"]] as const;

/** What differs between two versions of a vertical in what it says as data, such as `rubric films (passThreshold)`. */
export const whatDiffers = (before: string, after: string): ReadonlyArray<string> => {
  if (before === after) return [];
  const [was, is] = [decodeDefinition(before), decodeDefinition(after)].map(Option.getOrUndefined);
  if (was === undefined || is === undefined) return ["what the vertical exports"];
  const found = KINDS.flatMap(([kind, name]) => {
    const fieldsOf = (definition: typeof Definition.Type, id: string): Schema.JsonObject => definition[kind].find((item) => item.id === id) ?? {};
    return [...new Set([...was[kind], ...is[kind]].map(({ id }) => id))].flatMap((id) => {
      const [then, now] = [fieldsOf(was, id), fieldsOf(is, id)];
      const fields = [...new Set([...Object.keys(then), ...Object.keys(now)])].filter((field) => JSON.stringify(then[field]) !== JSON.stringify(now[field]));
      return fields.length === 0 ? [] : [`${name} ${id} (${fields.join(", ")})`];
    });
  });
  return found.length === 0 ? ["the vertical itself"] : found;
};

const forAPerson = (differs: string): string =>
  `Only a person decides this, and it is not what Factorify was started with: ${differs}. If you changed it, put it back and tell them what you suggest. If they did, tell them that it is used once Factorify is started again`;

/** The code of one vertical, which all its factories share. */
export const verticalCode = (
  file: PluginFile,
  partsOf: (exported: object | undefined) => {
    readonly workflows: ReadonlyArray<AnyWorkflow>;
    readonly toolsOf: (factoryId: string) => ReadonlyArray<Tool>;
    readonly boundToolsOf: (factoryId: string) => BoundAgentTools | undefined;
  },
): Effect.Effect<
  Omit<SupervisedFactory, "id" | "tools" | "boundTools"> & {
    readonly toolsOf: (factoryId: string) => ReadonlyArray<Tool>;
    readonly boundToolsOf: (factoryId: string) => BoundAgentTools | undefined;
  }
> =>
  Effect.gen(function* () {
    // Modules go by their real place, also when the vertical is a link.
    const entryFile = realpathSync(file.entryFile);
    const folder = yield* folderOf(dirname(entryFile));
    const definition = definitionOf(file.exported);
    const inUse = partsOf(file.exported);
    let { toolsOf, boundToolsOf } = inUse;

    const check = Effect.gen(function* () {
      let printed = "";
      const end = yield* runProcess({
        process: { bin: process.execPath, args: [...process.execArgv, CHECK_PROGRAM, file.source, entryFile], env: environment() },
        cwd: process.cwd(),
        timeoutMs: CHECK_MINUTES * 60_000,
        onStdout: (text) => {
          printed = (printed + text).slice(-MAX_PRINTED);
        },
      });
      const answer = Option.getOrUndefined(decodeAnswer(printed.trimEnd().split("\n").at(-1) ?? ""));
      if (answer === undefined) {
        return yield* Effect.fail(end?.timedOut ? `It was not loaded after ${CHECK_MINUTES} minutes` : `It ended before it was loaded. ${end?.stderr ?? ""}`.trimEnd());
      }
      if (answer.problem !== undefined) return yield* Effect.fail(answer.problem);
      const changed = whatDiffers(definition, answer.definition);
      if (changed.length === 0) return;
      return yield* Effect.fail(forAPerson(changed.join("; ")));
    });

    const load = Effect.gen(function* () {
      const { exported, problem } = yield* importPluginFile({ ...file, entryFile }, freshAddress(entryFile, folder));
      if (problem !== undefined) return yield* Effect.fail(problem);
      const { workflows, toolsOf: changed, boundToolsOf: changedBound } = partsOf(exported);
      const has = new Set(workflows.map(workflowKey));
      const gone = inUse.workflows.map(workflowKey).filter((key) => !has.has(key));
      // This worker would go on with it until it is started again, and the runs that wait for it would then wait for ever.
      if (gone.length > 0) return yield* Effect.fail(forAPerson(`it no longer has ${gone.join(", ")}, which runs may still wait for`));
      return {
        workflows,
        use: () => {
          toolsOf = changed;
          boundToolsOf = changedBound;
        },
      };
    });
    return { folder, check, load, toolsOf: (factoryId) => toolsOf(factoryId), boundToolsOf: (factoryId) => boundToolsOf(factoryId) };
  });
