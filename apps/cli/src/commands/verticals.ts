/** `factorify verticals`: whether this version can load every vertical, and what it finds in each. */
import { join, resolve } from "node:path";
import { listed } from "@factorify/application/control-plane/schemas";
import { Effect, FileSystem, Option, Schema } from "effect";
import type { Machine } from "../machine/machine";
import { type Command, printed, refuse } from "./command";

const Vertical = Schema.Struct({
  /** Its folder in `verticals/`. */
  name: Schema.String,
  /** What can be used of it, such as `factory films`. Empty when it does not load. */
  holds: Schema.Array(Schema.String),
  problems: Schema.Array(Schema.String),
});
export type Vertical = typeof Vertical.Type;

const Answer = Schema.fromJsonString(Schema.Struct({ verticals: Schema.Array(Vertical) }));
const encodeAnswer = Schema.encodeSync(Answer);
const decodeAnswer = Schema.decodeOption(Answer);

/** What `factorify verticals --json` printed: its last line, as a vertical may print something of its own. Undefined for anything else. */
export const readVerticals = (stdout: string): ReadonlyArray<Vertical> | undefined =>
  Option.getOrUndefined(decodeAnswer(stdout.trimEnd().split("\n").at(-1) ?? ""))?.verticals;

/** Asks the code that is in the checkout now, in a process of its own, what it can load of the verticals there. */
export const askVerticals = ({ checkout, run }: Machine) =>
  run("node", ["--import", "tsx", "apps/cli/src/factorify-cli.ts", "verticals", "--folder", join(checkout, "verticals"), "--json"], { cwd: checkout });

const checkVerticals = Effect.fnUntraced(function* (folder: string) {
  // Loaded here alone: it takes seconds, and every other command can do without.
  const { checkVerticalPlugin, importPluginFiles } = yield* Effect.promise(async () => ({
    ...(await import("@factorify/application/control-plane")),
    ...(await import("@factorify/application/control-plane/worker")),
  }));
  return (yield* importPluginFiles(folder)).map(({ source, exported, problem }): Vertical => {
    const name = source.replace(/^verticals\//, "");
    if (problem !== undefined) return { name, holds: [], problems: [problem] };
    const { plugin, warnings } = checkVerticalPlugin(source, exported);
    const kinds = [["factory", plugin?.factories], ["rubric", plugin?.rubrics], ["arm", plugin?.arms]] as const;
    return { name, holds: kinds.flatMap(([kind, all = []]) => all.map(({ id }) => `${kind} ${id}`)), problems: warnings };
  });
});

const describe = ({ name, holds, problems }: Vertical): ReadonlyArray<string> => [
  `verticals/${name} ${holds.length === 0 ? "does not load" : `holds ${listed(holds, 8)}`}.`,
  ...problems.map((problem) => `  !! ${problem.trimEnd().replaceAll("\n", "\n     ")}`),
];

export const verticals: Command = {
  usage: [
    "Usage: factorify verticals [--folder <folder>] [--json]",
    "",
    "Loads every vertical as the control plane does, and says what each holds and what is wrong with it.",
    "It ends with 1 when something is wrong. factorify update runs it before it restarts anything.",
    "",
    "  --folder <folder>  Where they are. Default: FACTORIFY_VERTICALS_DIR or ./verticals",
  ],
  takes: { words: [0, 0], values: ["folder"], switches: ["json"] },
  run: Effect.fnUntraced(function* ({ values, switches }, { env }) {
    const fs = yield* FileSystem.FileSystem;
    const folder = resolve(values.get("folder") ?? (env["FACTORIFY_VERTICALS_DIR"] || "verticals"));
    if (!(yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false)))) return yield* refuse(`There is no folder ${folder}.`);
    const found = yield* checkVerticals(folder);
    const exitCode = found.some(({ problems }) => problems.length > 0) ? 1 : 0;
    if (switches.has("json")) return printed(encodeAnswer({ verticals: found }), exitCode);
    return printed(found.length === 0 ? `There is no vertical in ${folder}.` : found.flatMap(describe).join("\n"), exitCode);
  }),
};
