/** `factorify verticals`: whether this version can load every vertical, and what it finds in each. */
import { resolve } from "node:path";
import { listed } from "@factorify/application/control-plane/schemas";
import { workflowKey } from "@factorify/sdk/protocol";
import { Effect, Option, Schema } from "effect";
import { isThere } from "../machine/files";
import type { Machine } from "../machine/machine";
import { verticalsOf } from "../machine/processes";
import { type Command, printed, refuse } from "./command";

const Vertical = Schema.Struct({
  /** Its folder in `verticals/`. */
  name: Schema.String,
  /** What can be used of it, such as `factory films`. Empty when it does not load. */
  holds: Schema.Array(Schema.String),
  /** What had to be left out, and why. */
  problems: Schema.Array(Schema.String),
  /** What works, but is likely a mistake. An older version does not say. */
  hints: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type Vertical = typeof Vertical.Type;

const Answer = Schema.fromJsonString(
  Schema.Struct({
    verticals: Schema.Array(Vertical),
    /** Every workflow that a worker with these verticals has, as `name@version`. An older version does not say. */
    workflows: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
);
const encodeAnswer = Schema.encodeSync(Answer);
const decodeAnswer = Schema.decodeOption(Answer);

/** The last line of what `factorify verticals --json` printed, as a vertical may print something of its own. Undefined for any other output. */
export const readAnswer = (stdout: string) => Option.getOrUndefined(decodeAnswer(stdout.trimEnd().split("\n").at(-1) ?? ""));

/** Why no worker starts with these workflows, when two of them go by one name and version. */
export const clashOf = (workflows: ReadonlyArray<string>): string | undefined => {
  const twice = new Set(workflows.filter((key, i) => workflows.indexOf(key) !== i));
  return twice.size === 0 ? undefined : `No worker starts with these: two workflows are ${listed([...twice])}. Rename one, or raise its version.`;
};

/** The folder of verticals that the checkout itself has. */
export const ownVerticals = ({ checkout }: Machine): string => verticalsOf(checkout, {});

/** Asks the code that is in the checkout now, in a process of its own, what it can load of the verticals in this folder. */
export const askVerticals = ({ checkout, run }: Machine, folder: string) =>
  Effect.map(run("node", ["--import", "tsx", "apps/cli/src/factorify-cli.ts", "verticals", "--folder", folder, "--json"], { cwd: checkout }), (ran) => ({ ran, answer: readAnswer(ran.stdout) }));

const checkVerticals = Effect.fnUntraced(function* (folder: string) {
  // Loaded here alone: it takes seconds, and every other command can do without.
  const { checkVerticalPlugin, foldersWithoutPlugin, importPluginFiles } = yield* Effect.promise(async () => ({
    ...(await import("@factorify/application/control-plane")),
    ...(await import("@factorify/application/control-plane/worker")),
  }));
  const taken = new Map<string, string>();
  const nameOf = (source: string) => source.replace(/^verticals\//, "");
  const found = (yield* importPluginFiles(folder)).map(({ source, exported, problem }): Vertical => {
    const name = nameOf(source);
    if (problem !== undefined) return { name, holds: [], problems: [problem] };
    const { plugin, warnings, hints } = checkVerticalPlugin(source, exported, taken);
    const kinds = [["factory", plugin?.factories], ["rubric", plugin?.rubrics], ["arm", plugin?.arms]] as const;
    return { name, holds: kinds.flatMap(([kind, all = []]) => all.map(({ id }) => `${kind} ${id}`)), problems: warnings, hints };
  });
  /** Folders that are no vertical, though they may have been meant as one. */
  const others = foldersWithoutPlugin(folder).map(({ source, hint }): Vertical => ({ name: nameOf(source), holds: [], problems: [], hints: [hint] }));
  return { found, others };
});

const describe = ({ name, holds, problems, hints = [] }: Vertical): ReadonlyArray<string> => [
  `verticals/${name} ${holds.length === 0 ? "does not load" : `holds ${listed(holds, 8)}`}.`,
  ...problems.map((problem) => `  !! ${problem.trimEnd().replaceAll("\n", "\n     ")}`),
  ...hints.map((hint) => `  ! ${hint}`),
];

export const verticals: Command = {
  usage: [
    "Usage: factorify verticals [--folder <folder>] [--json]",
    "",
    "Loads every vertical as the control plane does, and says what each holds and what is wrong with it.",
    "It ends with 1 when something had to be left out or no worker would start (!!), and not for what works but is",
    "likely a mistake (!).",
    "factorify update runs it before it restarts anything.",
    "",
    "  --folder <folder>  Where they are. Default: FACTORIFY_VERTICALS_DIR or ./verticals",
  ],
  takes: { words: [0, 0], values: ["folder"], switches: ["json"] },
  run: Effect.fnUntraced(function* ({ values, switches }, { env }) {
    const folder = resolve(values.get("folder") ?? (env["FACTORIFY_VERTICALS_DIR"] || "verticals"));
    if (!(yield* isThere(folder))) return yield* refuse(`There is no folder ${folder}.`);
    const { found, others } = yield* checkVerticals(folder);
    const { BUILT_IN_WORKFLOWS, loadWorkflows } = yield* Effect.promise(() => import("@factorify/worker"));
    const workflows = [...(yield* loadWorkflows(folder, { onlyLooks: true })).workflows, ...BUILT_IN_WORKFLOWS].map(workflowKey);
    const clash = clashOf(workflows);
    const exitCode = clash !== undefined || found.some(({ problems }) => problems.length > 0) ? 1 : 0;
    // Without the others: an update refuses when a vertical that is new to it holds nothing.
    if (switches.has("json")) return printed(encodeAnswer({ verticals: found, workflows }), exitCode);
    const all = [...found, ...others];
    if (all.length === 0) return printed(`There is no vertical in ${folder}.`);
    return printed([...all.flatMap(describe), ...(clash === undefined ? [] : [`!! ${clash}`])].join("\n"), exitCode);
  }),
};
