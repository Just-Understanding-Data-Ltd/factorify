/** `factorify import`: brings the work of another control plane into the one on this machine. */
import { dirname, join, resolve } from "node:path";
import type { ImportReport } from "@factorify/application/control-plane";
import { counted, listed } from "@factorify/application/control-plane/schemas";
import { atHome, r2FromEnv } from "@factorify/config";
import { Effect } from "effect";
import { envFileOf } from "../machine/env-file";
import { readSettings } from "../machine/processes";
import { type Command, type CommandContext, printed, refuse } from "./command";
import { databaseOf } from "./install";

/** Where the control plane of this machine keeps its things: as its service was installed, unless this shell says otherwise. */
const placesOf = Effect.fnUntraced(function* ({ machine, env }: CommandContext) {
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value));
  const settings = { ...(yield* readSettings(envFileOf(machine, "control-plane", undefined))), ...set };
  const dbPath = databaseOf(machine, settings);
  const folder = atHome(settings["FACTORIFY_ARTIFACTS_ROOT"] ?? "", machine.home);
  return { dbPath, artifactsRoot: folder ? resolve(machine.checkout, folder) : join(dirname(dbPath), "artifacts"), r2Bucket: r2FromEnv(settings)?.bucket };
});

const megabytes = (files: ReadonlyArray<{ readonly bytes: number }>): string => `${Math.ceil(files.reduce((sum, { bytes }) => sum + bytes, 0) / 1024 ** 2)} MB`;

/** A heading with what stands under it, or nothing when nothing does. */
const section = (heading: string, lines: ReadonlyArray<string>): ReadonlyArray<string> => (lines.length === 0 ? [] : [heading, ...lines.map((line) => `  ${line}`), ""]);

/** What a person has to know or to do besides. */
const remarks = ({ tables, files, runsHere }: ImportReport): ReadonlyArray<string> => {
  const took = (noun: string) => tables.some(({ decision, taken }) => taken > 0 && decision.noun[0] === noun);
  return [
    ...(runsHere > 0 ? [`${counted(runsHere, "run is", "runs are")} here already, and stay as they are here.`] : []),
    ...(took("factory") ? ["Its workflows are code: put the verticals of the other control plane in the verticals folder here."] : []),
    ...(took("schedule") || took("webhook") ? ["Its schedules and webhooks arrive paused. Turn on those that you want here."] : []),
    ...(took("webhook") ? ["A webhook takes no deliveries here unless both control planes have the same key for secrets. If not, make it again."] : []),
    ...(files.missing.length > 0 ? [`${counted(files.missing.length, "file")} of these runs ${files.missing.length === 1 ? "was" : "were"} not found: ${listed(files.missing, 3)}. Say where they are with --files.`] : []),
    ...(files.inOtherBuckets.length > 0
      ? [
          `${counted(files.inOtherBuckets.length, "file")} of these runs ${files.inOtherBuckets.length === 1 ? "is" : "are"} only in R2, in a bucket that this control plane does not use: ` +
            `${listed([...new Set(files.inOtherBuckets.map((address) => new URL(address).host))])}. Copy what is under runs/ there into the folder that you name with --files, ` +
            `or ${files.inOtherBuckets.length === 1 ? "it" : "they"} cannot be opened here.`,
        ]
      : []),
    "Sign-ins, API keys and access tokens do not come along. Set them up here, and start the other's workers with the address of this control plane.",
  ];
};

const describe = (report: ImportReport): ReadonlyArray<string> => {
  const { tables, evidence, files } = report;
  const taken = tables.flatMap(({ decision, taken: count }) => (count > 0 ? [counted(count, ...decision.noun)] : []));
  return [
    ...section(report.done ? "Taken:" : "To take:", [...(files.copy.length > 0 ? [`${counted(files.copy.length, "file")} (${megabytes(files.copy)})`] : []), ...taken]),
    ...section("What the runs of an arm counted there, for the arm of that name here:", evidence.map(({ armId, evidence: { trials } }) => `${armId}: ${counted(trials, "trial")}`)),
    ...section("Different in the two, so the one that is here stays:", tables.flatMap(({ decision, differ }) => differ.map((key) => `${decision.noun[0]} ${key}`))),
    ...section("Left behind:", tables.flatMap(({ decision, left }) => (decision.take === "never" && left > 0 ? [`${counted(left, ...decision.noun)}: ${decision.why}`] : []))),
    ...section("To know:", remarks(report)),
  ];
};

const quoted = (path: string): string => (/^[\w@%+=:,./~-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

export const importCommand: Command = {
  usage: [
    "Usage: factorify import <database file> [--files <folder>] [--yes]",
    "",
    "Brings the work of another control plane into the one on this machine: its runs with their files, what it spent,",
    "and its factories, schedules and the like where there are none of that name here. Stop both control planes and",
    "their workers first, and copy the database file and the artifacts folder of the other to this machine.",
    "It never changes what it takes from. Without --yes it only says what it would do. With --yes it keeps a copy of",
    "this control plane's database first, and then takes everything or nothing.",
    "",
    "  --files <folder>  The artifacts folder of the other control plane, or a copy of it. Files that it kept in a",
    "                    bucket of its own belong there too: what is under runs/ in the bucket",
    "  --yes             Do it",
  ],
  takes: { words: [1, 1], values: ["files"], switches: ["yes"] },
  run: Effect.fnUntraced(function* ({ words: [file = ""], values, switches }, context) {
    // Loaded here alone, as it takes seconds.
    const { importControlPlane } = yield* Effect.promise(() => import("@factorify/application/control-plane"));
    const places = yield* placesOf(context);
    const [from, files] = [resolve(file), values.get("files")];
    context.print(`From ${from} into ${places.dbPath}\n`);
    const report = yield* importControlPlane({
      from,
      files: files === undefined ? undefined : resolve(files),
      ...places,
      apply: switches.has("yes"),
      tell: context.print,
    }).pipe(Effect.mapError(({ message }) => refuse(`${message}\nNothing was taken.`)));

    if (report.problems.length > 0) {
      return printed([...(switches.has("yes") ? [] : describe(report)), ...section("In the way:", report.problems), "Nothing was taken."].join("\n"), 1);
    }
    const some = report.files.copy.length + report.evidence.length + report.tables.reduce((sum, { taken }) => sum + taken, 0) > 0;
    if (!some) return printed("There is nothing to take: all of it is here already.");
    const again = `pnpm factorify import ${quoted(file)}${files === undefined ? "" : ` --files ${quoted(files)}`} --yes`;
    return printed([...describe(report), report.done ? "Done. Start this control plane again." : `Nothing was changed. To do it: ${again}`].join("\n"));
  }),
};
