/**
 * Tidying the folders of this machine that config.toml names under [[tidy_folders]]: what nothing has written to
 * for long goes, by way of the bucket where that is asked for. The control plane passes the rules on with its
 * advice on run folders. Where they lead on this machine, and what stays whatever they say, is decided here.
 */
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { R2S3Config } from "@factorify/application/control-plane/worker";
import { ageText, atHome, CONTROL_PLANE_DEFAULTS, isNameInBucket, placeTidyFolder, type TidyFolder, tidyFolderFaults } from "@factorify/config";
import { Effect } from "effect";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import { machineFolder, stateFolder } from "./machine-share";
import { storeFolder } from "./store-folder";

const HOUR_MS = 3600 * 1000;

/** A file or folder of one of these names directly in a folder says that the folder stays, with all that is in it. */
const MARKS: ReadonlyArray<{ readonly names: ReadonlyArray<string>; readonly reason: string }> = [
  { names: ["KEEP", ".keep"], reason: "marked with a KEEP file" },
  { names: [".git"], reason: "a checkout of a repository, whose work may not be pushed" },
  { names: [".active", ".running"], reason: "work is under way in it" },
];

const markIn = (names: ReadonlyArray<string>): string | undefined => MARKS.find((mark) => mark.names.some((name) => names.includes(name)))?.reason;

/** Something that lies in a tidied folder, and why it went or stays. */
export interface TidiedThing {
  readonly path: string;
  readonly bytes: number;
  readonly reason: string;
}

/** A folder that is in the bucket whole, and no longer on this machine. */
export interface ArchivedFolder {
  readonly path: string;
  /** Each of its files is at this address followed by its path in the folder. */
  readonly uri: string;
  /** Where the list of its files is, with the size and SHA-256 of each. */
  readonly manifest: string;
  readonly files: number;
  readonly bytes: number;
}

export interface TidyReport {
  /** What went, or with `dryRun` what would go. */
  readonly removed: ReadonlyArray<TidiedThing>;
  readonly retained: ReadonlyArray<TidiedThing>;
  /** Of what went, the folders that are in the bucket now. */
  readonly archived: ReadonlyArray<ArchivedFolder>;
  /** What could not be done as config.toml says, each as a sentence for whoever looks after the machine. */
  readonly warnings: ReadonlyArray<string>;
}

export interface Tidying {
  readonly rules: ReadonlyArray<TidyFolder>;
  /** The bucket of this machine, when it has one. */
  readonly r2: R2S3Config | undefined;
  /** Say what would go, and change nothing here or in the bucket. */
  readonly dryRun?: boolean | undefined;
  /** The moment that ages are counted back from. */
  readonly now?: number | undefined;
  readonly home?: string | undefined;
  /** Folders that are looked after by rules of their own, beside what Factorify keeps itself: no rule may lie in one or hold one. */
  readonly apart?: ReadonlyArray<string> | undefined;
}

/** What Factorify keeps on a machine itself: the working folders of runs, its settings and its state. */
const factorifyFolders = (home: string): ReadonlyArray<string> => [
  ...new Set([
    DEFAULT_AGENT_WORKSPACE_ROOT,
    dirname(stateFolder("machine")),
    machineFolder(),
    dirname(atHome(CONTROL_PLANE_DEFAULTS.sqlitePath, home)),
    dirname(atHome(CONTROL_PLANE_DEFAULTS.configPath, home)),
  ]),
];

interface Measured {
  readonly bytes: number;
  /** When something in it was last written to. */
  readonly newestMs: number;
  /** What lies directly in it. None for a file or a link. */
  readonly names: ReadonlyArray<string> | undefined;
}

/** The size of a thing and the newest change anywhere in it. A link counts itself, and is never followed. */
const measure = async (target: string): Promise<Measured> => {
  const own = await lstat(target);
  if (!own.isDirectory()) return { bytes: own.size, newestMs: own.mtimeMs, names: undefined };
  let bytes = 0;
  let newestMs = own.mtimeMs;
  for (const entry of await readdir(target, { recursive: true, withFileTypes: true })) {
    const { size, mtimeMs } = await lstat(join(entry.parentPath, entry.name));
    newestMs = Math.max(newestMs, mtimeMs);
    if (!entry.isDirectory()) bytes += size;
  }
  return { bytes, newestMs, names: await readdir(target) };
};

/** What a promise gives, or in words why it gave nothing. */
const trying = <A>(work: () => Promise<A>): Effect.Effect<A, string> => Effect.tryPromise({ try: work, catch: (why) => (why instanceof Error ? why.message : String(why)) });

interface Candidate {
  readonly path: string;
  /** Its path from the folder of the rule, with "/" between its parts. */
  readonly within: string;
}

interface Looked {
  readonly candidates: ReadonlyArray<Candidate>;
  readonly retained: ReadonlyArray<TidiedThing>;
  readonly warnings: ReadonlyArray<string>;
}

/**
 * What a rule is about under its folder: the things that lie `depth` folders in and begin as it says. A folder on
 * the way that is hidden, is a link or bears a mark is not looked into, and neither is one that cannot be read.
 */
const look = (root: string, { prefix, depth }: TidyFolder): Effect.Effect<Looked> => {
  const candidates: Array<Candidate> = [];
  const retained: Array<TidiedThing> = [];
  const warnings: Array<string> = [];
  const into = (folder: string, within: ReadonlyArray<string>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const names = yield* trying(() => readdir(folder)).pipe(Effect.catch((why) => Effect.as(Effect.sync(() => warnings.push(`"${folder}" cannot be read, so nothing in it is tidied: ${why}`)), undefined)));
      if (names === undefined) return;
      const mark = markIn(names);
      if (mark !== undefined) {
        retained.push({ path: folder, bytes: 0, reason: `${mark}, so nothing in it is looked at` });
        return;
      }
      for (const name of [...names].sort()) {
        const path = join(folder, name);
        const isHidden = name.startsWith(".");
        if (within.length + 1 === depth) {
          if (!name.startsWith(prefix)) continue;
          if (isHidden && !prefix.startsWith(".")) retained.push({ path, bytes: 0, reason: "hidden: only a rule whose prefix begins with a dot is about such things" });
          else candidates.push({ path, within: [...within, name].join("/") });
          continue;
        }
        if (isHidden) continue;
        const isFolder = yield* trying(() => lstat(path)).pipe(
          Effect.map((stat) => stat.isDirectory()),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (isFolder) yield* into(path, [...within, name]);
      }
    });
  return Effect.as(into(root, []), { candidates, retained, warnings });
};

interface Decided extends TidiedThing {
  readonly goes: boolean;
  /** Why it could not be read, when it could not. */
  readonly unread?: string;
}

const UNREAD = "cannot be read, so it stays";

/** Whether one thing goes, and in a sentence why. */
const judge = (path: string, name: string, { bytes, newestMs, names }: Measured, { olderThanHours, how }: TidyFolder, now: number): Decided => {
  const stays = (reason: string): Decided => ({ path, bytes, reason, goes: false });
  // What does not say when it was written to has no age.
  if (!(newestMs > 0)) return { ...stays(UNREAD), unread: "it does not say when it was last written to" };
  const mark = names === undefined ? undefined : markIn(names);
  if (mark !== undefined) return stays(mark);
  if (now - newestMs < olderThanHours * HOUR_MS) return stays(`written to within ${ageText(olderThanHours)}`);
  if (how === "remove") return { path, bytes, reason: `nothing wrote to it for ${ageText(olderThanHours)}`, goes: true };
  if (names === undefined) return stays("a file by itself: only folders are kept in the bucket");
  if (!isNameInBucket(name)) return stays(`cannot be kept in the bucket as "${name}": a name there has letters, digits, ".", "-" and "_" only`);
  return { path, bytes, reason: `kept in the bucket and removed here: nothing wrote to it for ${ageText(olderThanHours)}`, goes: true };
};

const NO_BUCKET = "This machine has no bucket: set R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY where it starts.";

/** Where the links of a path lead, or the path itself when it is not there. */
const realOf = (path: string): Effect.Effect<string> => Effect.catch(trying(() => realpath(path)), () => Effect.succeed(path));

/**
 * Carry the rules out, one after the other. A rule that is not plainly safe on this machine does nothing, and
 * so does one whose folder is not here. Nothing fails: what could not be done is in `warnings`, and stays.
 */
export const tidyFolders = ({ rules, r2, dryRun = false, now = Date.now(), home = homedir(), apart: others = [] }: Tidying): Effect.Effect<TidyReport> =>
  Effect.gen(function* () {
    const apart = [...factorifyFolders(home), ...others];
    const removed: Array<TidiedThing> = [];
    const retained: Array<TidiedThing> = [];
    const archived: Array<ArchivedFolder> = [];
    const warnings: Array<string> = [];
    const real = { home: yield* realOf(home), apart: yield* Effect.forEach(apart, realOf) };

    for (const rule of rules) {
      const refuse = (faults: ReadonlyArray<string>) => warnings.push(`[[tidy_folders]] ${JSON.stringify(rule.path)} is not tidied: ${faults.join(" ")}`);
      const faults = tidyFolderFaults(rule);
      if (faults.length > 0) {
        refuse(faults.map(({ setting, what }) => `${setting} ${what}`));
        continue;
      }
      const written = placeTidyFolder(rule.path, { home, apart });
      if (written.faults.length > 0) {
        refuse(written.faults);
        continue;
      }
      // A folder that is not on this machine is another worker's to tidy.
      const root = yield* Effect.catch(trying(() => realpath(written.path)), () => Effect.succeed(undefined));
      if (root === undefined) continue;
      // A link must not lead a rule to where it could not have pointed itself.
      const led = placeTidyFolder(root, real);
      if (led.faults.length > 0) {
        refuse(led.faults);
        continue;
      }
      const found = yield* look(root, rule);
      retained.push(...found.retained);
      warnings.push(...found.warnings);
      const hasNoBucket = rule.how === "archive" && r2 === undefined;
      if (hasNoBucket && found.candidates.length > 0) warnings.push(`"${root}" is to be kept in the bucket before it is tidied. ${NO_BUCKET} Until then its folders stay.`);

      for (const { path, within } of found.candidates) {
        const name = `${rule.as}/${within}`;
        const { goes, unread, ...thing } = yield* trying(() => measure(path)).pipe(
          Effect.map((measured) => judge(path, name, measured, rule, now)),
          Effect.catch((why) => Effect.succeed<Decided>({ path, bytes: 0, reason: UNREAD, goes: false, unread: why })),
        );
        if (unread !== undefined) warnings.push(`"${path}" cannot be read, so it stays: ${unread}`);
        const stays = (reason: string) => retained.push({ ...thing, reason });
        if (!goes) retained.push(thing);
        else if (hasNoBucket) stays("no bucket on this machine to keep it in");
        else if (dryRun) removed.push(thing);
        else if (rule.how === "remove") {
          const failure = yield* trying(() => rm(path, { recursive: true, force: true })).pipe(
            Effect.as(undefined),
            Effect.catch((why) => Effect.succeed(why)),
          );
          if (failure === undefined) removed.push(thing);
          else {
            warnings.push(`"${path}" could not be removed: ${failure}`);
            stays("could not be removed");
          }
        } else {
          // The home folder stands for what must never go from this machine.
          const stored = yield* storeFolder({ r2, stepFolder: home }, { folder: path, as: name, thenRemove: true }).pipe(
            Effect.catch(({ message }) => Effect.as(Effect.sync(() => warnings.push(message)), undefined)),
          );
          if (stored === undefined) stays("could not be kept in the bucket, so it stays");
          else {
            removed.push(thing);
            archived.push({ path, uri: stored.uri, manifest: stored.manifest, files: stored.files, bytes: stored.bytes });
          }
        }
      }
    }
    return { removed, retained, archived, warnings };
  });

/**
 * Starts work unless what it started before is still under way: a pass that takes longer than the time to the
 * next one is not begun a second time beside itself. Answers whether it started.
 */
export const oneAtATime = (start: (work: Effect.Effect<void>) => void): ((work: Effect.Effect<void>) => boolean) => {
  let isUnderWay = false;
  return (work) => {
    if (isUnderWay) return false;
    isUnderWay = true;
    start(Effect.ensuring(work, Effect.sync(() => { isUnderWay = false; })));
    return true;
  };
};
