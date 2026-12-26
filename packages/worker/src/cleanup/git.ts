/** Asking git, which says what it tracks and ignores, and what is merged. It never asks anyone for a password. */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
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

/** Why git keeps a place, or undefined when it lets it go: it must ignore it and track nothing in it. */
export const keptByGit = (view: GitView, place: string): "tracked" | "tracked_unknown" | undefined => {
  if (view.kind === "none") return undefined;
  if (view.kind === "unknown") return "tracked_unknown";
  return view.ignored.has(place) && !view.tracked.has(place) ? undefined : "tracked";
};
