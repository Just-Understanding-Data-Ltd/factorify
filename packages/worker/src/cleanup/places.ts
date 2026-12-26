/**
 * The places of a rule, and what each holds. A root is found once, and refused when it is a link, a disk of its own, a
 * folder of the system, a home folder, one that holds keys, or one that Factorify keeps for itself. Below it no link is
 * ever followed: a link is a file like any other, and what it leads to is never touched.
 */
import { accessSync, constants, lstatSync, readdirSync, realpathSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { DiskSpace, KeptReason, Refusal } from "@factorify/cleanup/plan";
import { isOpenIn, type OpenFiles } from "./open-files.ts";

/** Where a batch moves what it removes, under the root: on the same disk, so that moving it is one step that cannot half happen. */
export const REMOVING = ".factorify-removing";

/** What always keeps a place, besides the markers of its rule. */
export const KEEP = "KEEP";

const SYSTEM = ["/System", "/usr", "/bin", "/sbin", "/etc", "/private/etc", "/Library", "/Applications", "/boot", "/dev", "/proc", "/sys", "/lib", "/lib64", "/snap", "/cores", "/var/db", "/private/var/db", "/var/lib"];
/** Folders of a home whose own contents are a person's. Further in, a folder may be named. */
const PERSONAL = new Set(["Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music", "Public", "Applications"]);
/** Folders of a home that hold keys and settings, which are never cleaned up at any depth. */
const SECRET = new Set([".ssh", ".gnupg", ".aws", ".config", ".kube", ".docker", ".password-store"]);

export const expandHome = (root: string): string => (root.startsWith("~/") ? join(homedir(), root.slice(2)) : root);

const isInside = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

/** Why a folder, as it really is, may not be the root of a clean-up of somebody's files. */
export const systemProblem = (real: string, home: string): string | undefined => {
  const parts = real.split(sep).filter((part) => part !== "");
  if (parts.length < 2) return "is a folder at the top of the disk";
  if (SYSTEM.some((folder) => isInside(real, folder))) return "is a folder of the system";
  if (isInside(home, real)) return "is a home folder, or holds one";
  if (!isInside(real, home)) return undefined;
  const [first = "", second = ""] = relative(home, real).split(sep);
  const depth = relative(home, real).split(sep).length;
  if (SECRET.has(first)) return "holds keys or settings";
  if (first === "Library" && !((second === "Caches" || second === "Logs") && depth >= 3)) return "is in Library, where only Library/Caches/<app> and Library/Logs/<app> may be cleaned up";
  if (first === ".local" && depth <= 3) return "is where programs keep what they need: name a folder further in";
  if (PERSONAL.has(first) && depth <= 2) return "is one of your own folders, or directly in one: name a folder further in";
  return undefined;
};

/** A root as it really is, or why nothing under it is looked at. */
export const resolveRoot = (written: string, { ownFolders, isOwn }: { readonly ownFolders: ReadonlyArray<string>; readonly isOwn: boolean }): { readonly root: string } | { readonly refused: Refusal } => {
  const path = expandHome(written);
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { refused: { code: "link", message: `${path} is a link, and links are never followed` } };
    if (!stat.isDirectory()) return { refused: { code: "not_folder", message: `${path} is no folder` } };
    const root = realpathSync(path);
    if (lstatSync(root).dev !== lstatSync(dirname(root)).dev) return { refused: { code: "other_disk", message: `${root} is a disk of its own: name a folder on it` } };
    if (isOwn) return { root };
    const problem = systemProblem(root, realpathSync(homedir()));
    if (problem !== undefined) return { refused: { code: "protected", message: `${root} ${problem}` } };
    const own = ownFolders.find((folder) => isInside(root, folder) || isInside(folder, root));
    if (own !== undefined) return { refused: { code: "protected", message: `${root} is in or holds ${own}, which Factorify keeps for itself` } };
    return { root };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT" ? { refused: { code: "missing", message: `${path} is not there` } } : { refused: { code: "unreadable", message: `${path} cannot be read: ${error instanceof Error ? error.message : "for no reason given"}` } };
  }
};

const globPattern = (glob: string): RegExp => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "s");

/** Whether a name is one that the patterns of a rule name: `*` stands for any characters, `?` for any one. */
export const matchesName = (name: string, globs: ReadonlyArray<string>): boolean => globs.some((glob) => globPattern(glob).test(name));

/**
 * The places of a rule: each entry `depth` levels below the root whose name matches. Folders on the way are entered only
 * when they are folders, not links. What a batch left in REMOVING comes too, and may go at once.
 */
export const placesUnder = (root: string, depth: number, globs: ReadonlyArray<string>): { readonly places: ReadonlyArray<string>; readonly leftovers: ReadonlyArray<string> } => {
  let level: ReadonlyArray<string> = [root];
  for (let at = 1; at <= depth; at += 1) {
    const next: Array<string> = [];
    for (const folder of level) {
      let entries;
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (folder === root && entry.name === REMOVING) continue;
        if (at < depth ? entry.isDirectory() : matchesName(entry.name, globs)) next.push(join(folder, entry.name));
      }
    }
    level = next;
  }
  let leftovers: ReadonlyArray<string> = [];
  try {
    leftovers = readdirSync(join(root, REMOVING)).map((name) => join(root, REMOVING, name));
  } catch {
    // Nothing was left.
  }
  return { places: level, leftovers };
};

/** What a place holds, as far as it was looked at, and why it stays when something in it keeps it. */
export interface Measured {
  readonly bytes: number;
  readonly newestMs: number;
  readonly dev: string;
  readonly ino: string;
  readonly reason?: KeptReason;
}

interface Looking {
  readonly open: OpenFiles;
  readonly markers: ReadonlySet<string>;
  readonly mostEntries: number;
  readonly deadlineMs: number;
}

const newestOf = (stat: { readonly mtimeMs: bigint; readonly ctimeMs: bigint }): number => Number(stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs);

/**
 * Walks a place without following links: what it holds on disk, when anything in it last changed, and the first thing
 * that keeps it. A file with other names elsewhere frees nothing, so it is not counted.
 */
export const measure = (place: string, { open, markers, mostEntries, deadlineMs }: Looking): Measured => {
  const top = lstatSync(place, { bigint: true });
  const dev = top.dev;
  let bytes = Number(top.blocks) * 512;
  let newestMs = newestOf(top);
  const kept = (reason: KeptReason): Measured => ({ bytes, newestMs, dev: String(dev), ino: String(top.ino), reason });
  if (open.ids.has(`${dev}:${top.ino}`) || isOpenIn(open, place)) return kept("open");
  if (place.includes("\uFFFD") || place.length > 1024) return kept("odd_name");
  try {
    accessSync(dirname(place), constants.W_OK);
  } catch {
    return kept("read_only");
  }
  if (!top.isDirectory()) return top.isFile() || top.isSymbolicLink() ? { bytes, newestMs, dev: String(dev), ino: String(top.ino) } : kept("special_file");
  const folders = [place];
  let entries = 0;
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    if (Date.now() > deadlineMs) return kept("over_limit");
    let names: ReadonlyArray<string>;
    try {
      names = readdirSync(folder);
    } catch {
      return kept("unreadable");
    }
    for (const name of names) {
      entries += 1;
      if (entries > mostEntries) return kept("too_big");
      if (name.includes("\uFFFD")) return kept("odd_name");
      if (markers.has(name)) return kept("keep_marker");
      const path = join(folder, name);
      let stat;
      try {
        stat = lstatSync(path, { bigint: true });
      } catch {
        return kept("unreadable");
      }
      if (stat.dev !== dev) return kept("other_disk");
      if (open.ids.has(`${stat.dev}:${stat.ino}`)) return kept("open");
      newestMs = Math.max(newestMs, newestOf(stat));
      if (stat.isDirectory()) folders.push(path);
      else if (!stat.isFile() && !stat.isSymbolicLink()) return kept("special_file");
      if (stat.isDirectory() || stat.isSymbolicLink() || stat.nlink === 1n) bytes += Number(stat.blocks) * 512;
    }
  }
  return { bytes, newestMs, dev: String(dev), ino: String(top.ino) };
};

/** What the disk of a folder holds, or null when it cannot be told. */
export const diskOf = (folder: string): DiskSpace | null => {
  try {
    const { bavail, blocks, bsize } = statfsSync(folder);
    return { freeBytes: bavail * bsize, totalBytes: blocks * bsize };
  } catch {
    return null;
  }
};
