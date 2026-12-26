/**
 * Looking at the linked worktrees of each repository, and removing those of a plan. A worktree goes only when git status
 * is clean, every file that git ignores in it is one that may go, it is old and quiet enough, every commit of its
 * branch is on the remote, and that branch is merged into the remote's default branch: its last commit is there, or
 * all of its changes are. git itself removes it, without --force, so it refuses whatever it would lose. Branches stay.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { type KeptPlace, type KeptReason, type RuleLook, tallyKept, type Worktree } from "@factorify/cleanup/plan";
import type { LookRepo, Removed, WorktreesLook, WorktreesLooked, WorktreesRemove } from "./inspect-protocol.ts";
import { git } from "./git.ts";
import { isOpenIn, type Inventory, type OpenFiles } from "./open-files.ts";
import { expandHome, matchesName, realPath, resolveRoot } from "./places.ts";

const ZERO = { count: 0, bytes: 0 } as const;

/** A worktree as `git worktree list --porcelain -z` says it. */
interface Listed {
  readonly path: string;
  readonly head: string;
  /** Without refs/heads/; empty when its HEAD is detached. */
  readonly branch: string;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly bare: boolean;
}

/** Reads the worktrees of a repository, the main one first. */
export const readWorktreeList = (output: string): ReadonlyArray<Listed> =>
  output
    .split("\0\0")
    .map((record) => record.split("\0").filter((field) => field !== ""))
    .filter((fields) => fields[0]?.startsWith("worktree ") === true)
    .map((fields) => {
      const value = (key: string) => fields.find((field) => field === key || field.startsWith(`${key} `))?.slice(key.length + 1);
      return {
        path: value("worktree") ?? "",
        head: value("HEAD") ?? "",
        branch: (value("branch") ?? "").replace(/^refs\/heads\//, ""),
        locked: value("locked") !== undefined,
        prunable: value("prunable") !== undefined,
        bare: value("bare") !== undefined,
      };
    });

const isInside = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}${sep}`);

/** When a worktree was made: its `.git` file is written then and not after. */
const madeAtMs = (path: string): number => {
  const { birthtimeMs, ctimeMs } = lstatSync(join(path, ".git"));
  return birthtimeMs > 0 ? birthtimeMs : ctimeMs;
};

/** When anything git knows of changed last: its last commit, its index, or the folder itself. */
const changedAtMs = (path: string): number => {
  const commitSec = Number(git(path, ["log", "-1", "--format=%ct"]).stdout.trim()) || 0;
  const index = git(path, ["rev-parse", "--git-path", "index"]).stdout.trim();
  let indexMs = 0;
  try {
    indexMs = lstatSync(index.startsWith(sep) ? index : join(path, index)).mtimeMs;
  } catch {
    // A worktree without an index has had nothing added.
  }
  return Math.max(commitSec * 1000, indexMs, lstatSync(path).mtimeMs);
};

/** The default branch of the remote, as `<remote>/<branch>`, or undefined when it cannot be told. */
const defaultOf = (repo: string, { remote, defaultBranch }: LookRepo): string | undefined => {
  if (defaultBranch !== "") return `${remote}/${defaultBranch}`;
  const said = git(repo, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]);
  return said.code === 0 && said.stdout.trim() !== "" ? said.stdout.trim() : undefined;
};

/** How a commit is shown merged into the default branch, or why it is not. */
const mergedInto = (repo: string, head: string, target: string, ways: LookRepo["mergedBy"]): Worktree["mergedBy"] | "not_merged" | "merge_unknown" => {
  if (ways.includes("tip")) {
    const ancestor = git(repo, ["merge-base", "--is-ancestor", head, target]);
    if (ancestor.code === 0) return "tip";
    if (ancestor.code !== 1) return "merge_unknown";
  }
  if (ways.includes("content")) {
    // Merging it in would change nothing: all of its changes are there, as after a squash merge.
    const merged = git(repo, ["merge-tree", "--write-tree", target, head]);
    if (merged.code === 1) return "not_merged";
    const tree = git(repo, ["rev-parse", `${target}^{tree}`]);
    if (merged.code !== 0 || tree.code !== 0) return "merge_unknown";
    return merged.stdout.split("\n")[0]?.trim() === tree.stdout.trim() ? "content" : "not_merged";
  }
  return "not_merged";
};

/** Why git status keeps a worktree: something changed or untracked, or an ignored file that may not go. */
const statusKeeps = (path: string, ignoredMayGo: ReadonlyArray<string>): KeptReason | undefined => {
  const status = git(path, ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all"]);
  if (status.code !== 0) return "merge_unknown";
  for (const entry of status.stdout.split("\0").filter((field) => field !== "")) {
    if (!entry.startsWith("!! ")) return "dirty";
    const name = entry.slice(3).replace(/\/$/, "").split("/").at(-1) ?? "";
    if (!matchesName(name, ignoredMayGo)) return "ignored_files";
  }
  return undefined;
};

interface Judged {
  readonly worktree?: Worktree;
  readonly reason?: KeptReason;
}

/** Whether one worktree may go, and how its branch was shown merged. */
const judge = (repo: string, rule: LookRepo, listed: Listed, { open, nowMs, inside }: { readonly open: OpenFiles; readonly nowMs: number; readonly inside: ReadonlyArray<string> }): Judged => {
  if (listed.prunable || !existsSync(listed.path)) return { reason: "gone" };
  if (listed.locked) return { reason: "locked" };
  const path = realpathSync.native(listed.path);
  if (inside.length > 0 && !inside.some((folder) => isInside(path, folder))) return { reason: "outside" };
  if (listed.branch === "") return { reason: "detached" };
  const target = defaultOf(repo, rule);
  if (target === undefined) return { reason: "merge_unknown" };
  if (target === `${rule.remote}/${listed.branch}`) return { reason: "default_branch" };
  if (isOpenIn(open, path)) return { reason: "open" };
  if (nowMs - madeAtMs(path) < rule.minAgeMs) return { reason: "young" };
  if (nowMs - changedAtMs(path) < rule.unchangedMs) return { reason: "recent" };
  const byStatus = statusKeeps(path, rule.ignoredMayGo);
  if (byStatus !== undefined) return { reason: byStatus };
  const unpushed = git(repo, ["rev-list", "--count", listed.head, "--not", `--remotes=${rule.remote}`]);
  if (unpushed.code !== 0) return { reason: "merge_unknown" };
  if (unpushed.stdout.trim() !== "0") return { reason: "unpushed" };
  const merged = mergedInto(repo, listed.head, target, rule.mergedBy);
  if (merged === "not_merged" || merged === "merge_unknown") return { reason: merged };
  return { worktree: { repo: rule.repo, path, branch: listed.branch, head: listed.head, mergedBy: merged } };
};

/** A worktree that changes while it is looked at stays. */
const judgeSafely = (...args: Parameters<typeof judge>): Judged => {
  try {
    return judge(...args);
  } catch {
    return { reason: "unreadable" };
  }
};

/** A repository as it really is, its worktrees, and the folders they must be in. */
const openRepo = (rule: LookRepo, ownFolders: ReadonlyArray<string>) => {
  // The repository itself is never removed, only its linked worktrees, so it may be in any folder.
  const found = resolveRoot(rule.repo, { ownFolders, isOwn: true });
  if ("refused" in found) return found;
  const repo = found.root;
  if (rule.fetch) {
    // Never pruning, whatever fetch.prune says, so that the branch of a squash-merged worktree that was deleted on the
    // remote still shows that it was pushed.
    const fetched = git(repo, ["fetch", "--quiet", "--no-prune", rule.remote], { timeoutMs: 180_000 });
    if (fetched.code !== 0) return { refused: { code: "fetch_failed", message: `git fetch ${rule.remote} failed in ${repo}: ${fetched.stderr.trim() || `it ended with ${fetched.code}`}` } };
  }
  const listed = git(repo, ["worktree", "list", "--porcelain", "-z"]);
  if (listed.missing) return { refused: { code: "git_missing", message: "git is not installed" } };
  if (listed.code !== 0) return { refused: { code: "not_a_repo", message: `${repo} is no git repository: ${listed.stderr.trim()}` } };
  // As they really are, as the paths of the worktrees are. One that is not there still allows nothing outside it.
  const inside = rule.inside.map((folder) => realPath(expandHome(folder)));
  return { repo, worktrees: readWorktreeList(listed.stdout).slice(1).filter(({ bare }) => !bare), inside };
};

/** The linked worktrees of each repository that may go, and why the others stay. */
export const lookAtWorktrees = (request: WorktreesLook, inventory: Inventory): WorktreesLooked => {
  if ("problem" in inventory) return { rules: [], worktrees: [], kept: [], refused: { code: "open_files_unknown", message: inventory.problem } };
  const kept: Array<KeptPlace> = [];
  const worktrees: Array<Worktree> = [];
  const rules: Array<RuleLook> = [];
  for (const rule of request.repos) {
    const opened = openRepo(rule, request.ownFolders);
    if ("refused" in opened) {
      rules.push({ rule: rule.repo, root: rule.repo, firstLook: false, refused: opened.refused, seen: ZERO, removable: ZERO });
      continue;
    }
    let removable = 0;
    for (const listed of opened.worktrees) {
      if (Date.now() > request.deadlineMs) {
        kept.push({ reason: "over_limit", bytes: 0, path: listed.path });
        continue;
      }
      const { worktree, reason = "unreadable" } = judgeSafely(opened.repo, rule, listed, { open: inventory.open, nowMs: request.nowMs, inside: opened.inside });
      if (worktree === undefined) kept.push({ reason, bytes: 0, path: listed.path });
      else {
        worktrees.push(worktree);
        removable += 1;
      }
    }
    rules.push({ rule: rule.repo, root: opened.repo, firstLook: false, seen: { count: opened.worktrees.length, bytes: 0 }, removable: { count: removable, bytes: 0 } });
  }
  return { rules, worktrees, kept: tallyKept(kept) };
};

/** Removes the worktrees of a plan that may still go, each judged again first, by `git worktree remove` without --force. */
export const removeWorktrees = (request: WorktreesRemove, inventory: Inventory): Removed => {
  if ("problem" in inventory) return { removed: ZERO, kept: [], failed: [], freeBytesAfter: null, refused: { code: "open_files_unknown", message: inventory.problem } };
  const removed = { count: 0, bytes: 0 };
  const kept: Array<KeptPlace> = [];
  const failed: Array<{ readonly path: string; readonly message: string }> = [];
  for (const planned of request.worktrees) {
    const keep = (reason: KeptReason) => kept.push({ reason, bytes: 0, path: planned.path });
    const rule = request.repos.find(({ repo }) => repo === planned.repo);
    const opened = rule && openRepo({ ...rule, fetch: false }, request.ownFolders);
    if (!rule || !opened || "refused" in opened) {
      keep("changed");
      continue;
    }
    const listed = opened.worktrees.find(({ path }) => path === planned.path || (existsSync(path) && realpathSync.native(path) === planned.path));
    if (!listed) {
      keep("gone");
      continue;
    }
    if (listed.head !== planned.head || listed.branch !== planned.branch) {
      keep("changed");
      continue;
    }
    const { worktree, reason = "unreadable" } = judgeSafely(opened.repo, rule, listed, { open: inventory.open, nowMs: request.nowMs, inside: opened.inside });
    if (worktree === undefined) {
      keep(reason);
      continue;
    }
    const gone = git(opened.repo, ["worktree", "remove", planned.path], { timeoutMs: 600_000 });
    if (gone.code === 0) removed.count += 1;
    else failed.push({ path: planned.path, message: gone.stderr.trim() || `git worktree remove ended with ${gone.code}` });
  }
  return { removed, kept, failed, freeBytesAfter: null };
};
