/** Asking git, which says what it tracks and ignores, and what is merged. It never asks anyone for a password. */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export interface Ran {
  /** Null when it did not end by itself. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** git is not installed. */
  readonly missing: boolean;
}

const QUIET = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };

export const git = (cwd: string, args: ReadonlyArray<string>, { input, timeoutMs = 60_000 }: { readonly input?: string; readonly timeoutMs?: number } = {}): Ran => {
  const ran = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, timeout: timeoutMs, maxBuffer: 256 << 20, env: { ...process.env, ...QUIET } });
  const missing = ran.error !== undefined && "code" in ran.error && ran.error.code === "ENOENT";
  return { code: ran.status, stdout: ran.stdout ?? "", stderr: (ran.stderr ?? "").slice(-2000), missing };
};

const GIT = ".git";

/** Whether a .git is the folder of a repository, or a file that leads a worktree or a submodule to one elsewhere. */
export const dotGitKind = (path: string): "git_repo" | "git_worktree" => {
  try {
    return lstatSync(path).isDirectory() ? "git_repo" : "git_worktree";
  } catch {
    return "git_repo";
  }
};

/**
 * Whether a folder that has these names in it is a repository or a worktree of its own. A bare repository has no .git:
 * git knows one by what it holds.
 */
export const repositoryIn = (folder: string, has: (name: string) => boolean): "git_repo" | "git_worktree" | undefined => {
  if (has(GIT)) return dotGitKind(join(folder, GIT));
  return has("HEAD") && has("objects") && has("refs") ? "git_repo" : undefined;
};

const exists = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** Whether a folder or one above it holds `.git`, which git itself is not needed to see. */
const looksLikeRepo = (folder: string): boolean => {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (dirname(at) === at) return false;
  }
};

/** What git says of the places under one root. */
export type GitView =
  | { readonly kind: "none" }
  | { readonly kind: "unknown"; readonly why: string }
  | { readonly kind: "repo"; readonly top: string; readonly ignored: ReadonlySet<string>; readonly tracked: ReadonlySet<string> };

const fields = (text: string): ReadonlyArray<string> => text.split("\0").filter((field) => field !== "");

/**
 * Of these places under `root`, those that git ignores, and those that hold something it tracks. Outside a repository
 * git has nothing to say; when it cannot be asked inside one, nothing in it is known.
 */
export const gitView = (root: string, places: ReadonlyArray<string>): GitView => {
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (top.missing || top.code === null) return looksLikeRepo(root) ? { kind: "unknown", why: top.missing ? "git is not installed" : "git did not answer" } : { kind: "none" };
  if (top.code !== 0) return /not a git repository/i.test(top.stderr) ? { kind: "none" } : { kind: "unknown", why: top.stderr.trim() || `git ended with ${top.code}` };
  const topFolder = top.stdout.trim();
  if (places.length === 0) return { kind: "repo", top: topFolder, ignored: new Set(), tracked: new Set() };
  const checked = git(topFolder, ["check-ignore", "-z", "--stdin"], { input: `${places.join("\0")}\0` });
  // 1 says that none of them is ignored.
  if (checked.code !== 0 && checked.code !== 1) return { kind: "unknown", why: checked.stderr.trim() || "git check-ignore failed" };
  const rootInTop = relative(topFolder, root);
  const listed = git(topFolder, ["ls-files", "-z", "--full-name", "--", rootInTop === "" ? "." : rootInTop]);
  if (listed.code !== 0) return { kind: "unknown", why: listed.stderr.trim() || "git ls-files failed" };
  const asked = new Set(places);
  const tracked = new Set<string>();
  for (const file of fields(listed.stdout)) {
    for (let path = join(topFolder, file); path.length > root.length; path = dirname(path)) {
      if (!asked.has(path)) continue;
      tracked.add(path);
      break;
    }
  }
  return { kind: "repo", top: topFolder, ignored: new Set(fields(checked.stdout).map((path) => (path.startsWith(sep) ? path : join(topFolder, path)))), tracked };
};

/**
 * What git says of each of these places under `root`, asked in the repository nearest to it: one between the root and
 * the place when there is one, as when the root holds projects of their own, or else wherever the root is.
 */
export const gitViews = (root: string, places: ReadonlyArray<string>): ((place: string) => GitView) => {
  const known = new Map<string, boolean>();
  const isRepository = (folder: string): boolean => {
    const was = known.get(folder);
    if (was !== undefined) return was;
    const is = repositoryIn(folder, (name) => exists(join(folder, name))) !== undefined;
    known.set(folder, is);
    return is;
  };
  const askedIn = (place: string): string => {
    for (let at = dirname(place); at.length > root.length; at = dirname(at)) if (isRepository(at)) return at;
    return root;
  };
  const byFolder = new Map<string, Array<string>>();
  for (const place of places) {
    const folder = askedIn(place);
    const under = byFolder.get(folder);
    if (under === undefined) byFolder.set(folder, [place]);
    else under.push(place);
  }
  const views = new Map([...byFolder].map(([folder, under]) => [folder, gitView(folder, under)]));
  return (place) => views.get(askedIn(place)) ?? { kind: "unknown", why: `git was not asked about ${place}` };
};

/** Why git keeps a place, or undefined when it lets it go: it must ignore it and track nothing in it. */
export const keptByGit = (view: GitView, place: string): "tracked" | "tracked_unknown" | undefined => {
  if (view.kind === "none") return undefined;
  if (view.kind === "unknown") return "tracked_unknown";
  return view.ignored.has(place) && !view.tracked.has(place) ? undefined : "tracked";
};
