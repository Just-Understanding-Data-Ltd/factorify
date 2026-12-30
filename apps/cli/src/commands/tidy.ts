/** `factorify tidy`: the folders that [[tidy_folders]] of config.toml names, tidied on this machine now, or only looked at. */
import { resolve } from "node:path";
import { atHome, CONTROL_PLANE_DEFAULTS, r2FromEnv, readFactorifyConfigToml } from "@factorify/config";
import { type TidiedThing, tidyFolders, type TidyReport } from "@factorify/worker";
import { Effect, FileSystem } from "effect";
import { type Command, printed, refuse } from "./command";

const usage = [
  "Usage: factorify tidy [--dry-run] [--json]",
  "",
  "Tidies the folders of this machine that [[tidy_folders]] in config.toml names, as a worker does by itself every",
  "five minutes: what nothing has written to for as long as a rule says goes, by way of the bucket where it says so.",
  "",
  "  --dry-run   Say what would go and what stays, and change nothing here or in the bucket",
  "  --json      The same as JSON, for a script",
  "",
  "It reads the config.toml of this machine: FACTORIFY_CONFIG_PATH, or ~/.config/factorify/config.toml.",
  'A rule with how = "archive" needs R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, as a worker does.',
];

const UNITS = ["bytes", "KB", "MB", "GB", "TB"];

const sizeText = (bytes: number): string => {
  const unit = Math.min(UNITS.length - 1, bytes < 1 ? 0 : Math.floor(Math.log(bytes) / Math.log(1024)));
  const amount = bytes / 1024 ** unit;
  return `${unit === 0 ? amount : amount.toFixed(1)} ${UNITS[unit] ?? ""}`;
};

const bytesOf = (things: ReadonlyArray<TidiedThing>): number => things.reduce((sum, { bytes }) => sum + bytes, 0);

const counted = (count: number): string => `${count} ${count === 1 ? "thing" : "things"}`;

/** How many are named of what stays for one reason: a folder of thousands is told by its number. */
const NAMED = 3;

/** What stays, counted by why. */
const stays = (retained: ReadonlyArray<TidiedThing>): ReadonlyArray<string> => {
  const reasons = new Map<string, Array<string>>();
  for (const { path, reason } of retained) reasons.set(reason, [...(reasons.get(reason) ?? []), path]);
  return [...reasons].map(([reason, paths]) => `  ${paths.length}  ${reason}: ${paths.slice(0, NAMED).join(", ")}${paths.length > NAMED ? ` and ${paths.length - NAMED} more` : ""}`);
};

/** What a pass did, or would do, as lines for a person. */
export const tidyLines = ({ removed, retained, archived, warnings }: TidyReport, dryRun: boolean): ReadonlyArray<string> => [
  ...(removed.length === 0
    ? [dryRun ? "Nothing would go." : "Nothing went."]
    : [`${dryRun ? "Would remove" : "Removed"} ${counted(removed.length)}, ${sizeText(bytesOf(removed))}:`, ...removed.map(({ path, bytes, reason }) => `  ${path}  ${sizeText(bytes)}  ${reason}`)]),
  ...(archived.length === 0 ? [] : ["", "In the bucket now:", ...archived.map(({ path, uri, manifest }) => `  ${path}  ${uri}  (its files are listed in ${manifest})`)]),
  ...(retained.length === 0 ? [] : ["", `Stays (${retained.length}):`, ...stays(retained)]),
  ...(warnings.length === 0 ? [] : ["", "Warnings:", ...warnings.map((warning) => `  ${warning}`)]),
  ...(dryRun && removed.length > 0 ? ["", "Nothing was changed. Without --dry-run these go, and a worker removes them by itself."] : []),
];

export const tidy: Command = {
  usage,
  takes: { words: [0, 0], values: [], switches: ["dry-run", "json"] },
  run: ({ switches }, { env, machine }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dryRun = switches.has("dry-run");
      const path = atHome(env["FACTORIFY_CONFIG_PATH"] || CONTROL_PLANE_DEFAULTS.configPath, machine.home);
      const text = yield* fs.readFileString(path).pipe(
        Effect.mapError(() => refuse(`No config.toml at ${path}. Run this where the settings of the control plane are, or name the file with FACTORIFY_CONFIG_PATH.`)),
      );
      const read = yield* Effect.try({ try: () => readFactorifyConfigToml(text), catch: (why) => refuse(`${path} cannot be read: ${why instanceof Error ? why.message : String(why)}`) });
      const unused = read.warnings.filter(({ setting }) => setting === "tidy_folders" || setting.startsWith("tidy_folders.")).map(({ line, message }) => `${path} line ${line}: ${message}`);
      const artifactsRoot = env["FACTORIFY_ARTIFACTS_ROOT"];
      const apart = artifactsRoot ? [resolve(atHome(artifactsRoot, machine.home))] : [];
      const report = yield* tidyFolders({ rules: read.config.tidyFolders, r2: r2FromEnv(env), dryRun, home: machine.home, apart });
      const all = { ...report, warnings: [...unused, ...report.warnings] };
      if (switches.has("json")) return printed(JSON.stringify({ dryRun, ...all }));
      if (read.config.tidyFolders.length === 0 && unused.length === 0) return printed(`${path} names no [[tidy_folders]], so there is nothing to tidy.`);
      return printed(tidyLines(all, dryRun).join("\n"));
    }),
};
