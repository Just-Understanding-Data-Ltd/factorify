/** `factorify verticals`: whether this version can load every vertical, and what it finds in each. */
import { join, resolve } from "node:path";
import { listed } from "@factorify/application/control-plane/schemas";
import { workflowKey } from "@factorify/sdk/protocol";
import { Effect, Option, Schema } from "effect";
import { isThere } from "../machine/files";
import type { Machine } from "../machine/machine";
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

/** The last line of what `factorify verticals --json` printed, as a vertical may print something of its own. */
const readAnswer = (stdout: string) => Option.getOrUndefined(decodeAnswer(stdout.trimEnd().split("\n").at(-1) ?? ""));
/** The verticals it found, and the workflows. Undefined for any other output. */
export const readVerticals = (stdout: string): ReadonlyArray<Vertical> | undefined => readAnswer(stdout)?.verticals;
export const readWorkflows = (stdout: string): ReadonlyArray<string> | undefined => readAnswer(stdout)?.workflows;

/** Why no worker starts with these workflows, when two of them go by one name and version. */
export const clashOf = (workflows: ReadonlyArray<string>): string | undefined => {
  const twice = new Set(workflows.filter((key, i) => workflows.indexOf(key) !== i));
  return twice.size === 0 ? undefined : `No worker starts with these: two workflows are ${listed([...twice])}. Rename one, or raise its version.`;
};

/** Asks the code that is in the checkout now, in a process of its own, what it can load of the verticals there. */
export const askVerticals = ({ checkout, run }: Machine) =>
  run("node", ["--import", "tsx", "apps/cli/src/factorify-cli.ts", "verticals", "--folder", join(checkout, "verticals"), "--json"], { cwd: checkout });

const checkVerticals = Effect.fnUntraced(function* (folder: string) {
  // Loaded here alone: it takes seconds, and every other command can do without.
  const { checkVerticalPlugin, importPluginFiles } = yield* Effect.promise(async () => ({
    ...(await import("@factorify/application/control-plane")),
    ...(await import("@factorify/application/control-plane/worker")),
  }));
  const taken = new Map<string, string>();
  return (yield* importPluginFiles(folder)).map(({ source, exported, problem }): Vertical => {
    const name = source.replace(/^verticals\//, "");
    if (problem !== undefined) return { name, holds: [], problems: [problem] };
    const { plugin, warnings, hints } = checkVerticalPlugin(source, exported, taken);
    const kinds = [["factory", plugin?.factories], ["rubric", plugin?.rubrics], ["arm", plugin?.arms]] as const;
    return { name, holds: kinds.flatMap(([kind, all = []]) => all.map(({ id }) => `${kind} ${id}`)), problems: warnings, hints };
  });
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
    const found = yield* checkVerticals(folder);
    const { BUILT_IN_WORKFLOWS, loadWorkflows } = yield* Effect.promise(() => import("@factorify/worker"));
    const workflows = [...(yield* loadWorkflows(folder)).workflows, ...BUILT_IN_WORKFLOWS].map(workflowKey);
    const clash = clashOf(workflows);
    const exitCode = clash !== undefined || found.some(({ problems }) => problems.length > 0) ? 1 : 0;
    if (switches.has("json")) return printed(encodeAnswer({ verticals: found, workflows }), exitCode);
    if (found.length === 0) return printed(`There is no vertical in ${folder}.`);
    return printed([...found.flatMap(describe), ...(clash === undefined ? [] : [`!! ${clash}`])].join("\n"), exitCode);
  }),
};
