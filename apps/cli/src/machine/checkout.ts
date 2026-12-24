/** A checkout of Factorify: what is newer, how it is moved to another commit, and how it is made ready to run. */
import { dirname, join } from "node:path";
import { counted } from "@factorify/application/control-plane/schemas";
import { Effect, FileSystem } from "effect";
import { type CommandContext, refuse } from "../commands/command";
import { isThere, removeFile, writeFile } from "./files";
import { answerOf, type Machine, mustRun } from "./machine";
import { VERTICALS_DIR, verticalsOf } from "./processes";

interface Checkout {
  /** The commit it is at. */
  readonly head: string;
  readonly branch: string | undefined;
  /** The branch of a remote that its branch follows, such as `origin/main`. */
  readonly follows: string | undefined;
  /** Tracked files that differ from the commit. */
  readonly changed: ReadonlyArray<string>;
}

interface Target {
  readonly from: string;
  readonly commit: string;
  /** How many commits it has that the checkout lacks. */
  readonly behind: number;
  /** What it was found by: `origin/main`, or what was typed. */
  readonly name: string;
}

/** Git, in this checkout. It fails rather than ask for a password that nobody is there to type. */
const askGit = (machine: Machine, ...args: ReadonlyArray<string>) => machine.run("git", ["-C", machine.checkout, ...args], { env: { GIT_TERMINAL_PROMPT: "0" } });

const git = (machine: Machine, what: string, ...args: ReadonlyArray<string>) =>
  mustRun(machine, what, "git", ["-C", machine.checkout, ...args], { env: { GIT_TERMINAL_PROMPT: "0" } });

export const readCheckout = Effect.fnUntraced(function* (machine: Machine) {
  if (!(yield* isThere(join(machine.checkout, ".git")))) {
    return yield* refuse(`${machine.checkout} was not made with git clone, so there is nothing to update it from.`);
  }
  const status = yield* git(machine, "Reading the checkout", "status", "--porcelain=v2", "--branch", "--untracked-files=no");
  const changed = yield* git(machine, "Reading the checkout", "diff", "--name-only", "HEAD");
  const said = (name: string) => new RegExp(`^# branch\\.${name} (.+)$`, "m").exec(status)?.[1];
  const branch = said("head");
  return {
    head: said("oid") ?? "",
    branch: branch === "(detached)" ? undefined : branch,
    follows: said("upstream"),
    changed: changed.split("\n").filter((file) => file !== ""),
  } satisfies Checkout;
});

const commitOf = (machine: Machine, name: string) =>
  // A name that starts with a dash is an option to git.
  name.startsWith("-")
    ? Effect.succeed(undefined)
    : askGit(machine, "rev-parse", "--verify", "--quiet", `${name}^{commit}`).pipe(Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout.trim() : undefined)));

const countOf = (machine: Machine, ...commits: ReadonlyArray<string>) =>
  git(machine, "Counting commits", "rev-list", "--count", ...commits).pipe(Effect.map(Number));

/**
 * Asks the remote for newer commits, and answers where an update goes: to the end of the branch that is followed, or to
 * the commit `to`, which may also be a branch that only the remote has.
 */
export const findTarget = Effect.fnUntraced(function* (machine: Machine, to: string | undefined) {
  const { head, branch, follows } = yield* readCheckout(machine);
  const fetched = yield* Effect.result(git(machine, "Asking for newer commits", "fetch", "--quiet"));

  if (to !== undefined) {
    const here = yield* commitOf(machine, to);
    const name = here === undefined ? `origin/${to}` : to;
    const commit = here ?? (yield* commitOf(machine, name));
    if (commit === undefined) return yield* fetched._tag === "Failure" ? fetched.failure : refuse(`There is no commit "${to}" here, and none on the remote.`);
    const lost = yield* countOf(machine, "HEAD", "--not", commit, "--remotes");
    if (lost > 0) {
      return yield* refuse(`${counted(lost, "commit")} of this checkout ${lost === 1 ? "is" : "are"} on no remote, and going to "${to}" would leave ${lost === 1 ? "it" : "them"} behind. Push ${lost === 1 ? "it" : "them"} first.`);
    }
    return { from: head, commit, behind: yield* countOf(machine, `HEAD..${commit}`), name } satisfies Target;
  }

  const sayWhich = "so nothing says what is newer. Say which commit to run: --to origin/main";
  if (branch === undefined) return yield* refuse(`This checkout is on no branch, ${sayWhich}`);
  if (follows === undefined) return yield* refuse(`The branch "${branch}" follows no branch of a remote, ${sayWhich}`);
  if (fetched._tag === "Failure") return yield* fetched.failure;
  const newest = yield* commitOf(machine, `${branch}@{upstream}`);
  if (newest === undefined) return yield* refuse(`${follows} is gone, ${sayWhich}`);
  const behind = yield* countOf(machine, `HEAD..${newest}`);
  const ahead = yield* countOf(machine, `${newest}..HEAD`);
  if (ahead > 0 && behind > 0) {
    return yield* refuse(`"${branch}" has ${counted(ahead, "commit")} that ${follows} does not have, and lacks ${counted(behind, "commit")} of it. Bring them together first, or say which commit to run: --to <commit>`);
  }
  return { from: head, commit: behind > 0 ? newest : head, behind, name: follows } satisfies Target;
});

/** What package.json holds at a commit. */
export const packageAt = (machine: Machine, commit: string) => git(machine, "Reading its version", "show", `${commit}:package.json`);

/** The file that holds SCHEMA_VERSION, which says up to where a version knows the tables of the database. */
export const MIGRATIONS = "packages/application/src/platform/db/migrations.ts";

/** Which tables of the database the code at a commit knows. Undefined for a version from before they had a number. */
export const tablesAt = (machine: Machine, commit: string) =>
  Effect.map(askGit(machine, "show", `${commit}:${MIGRATIONS}`), ({ stdout }) => {
    const found = /^export const SCHEMA_VERSION = (\d+);$/m.exec(stdout)?.[1];
    return found === undefined ? undefined : Number(found);
  });

/** There from when the checkout is moved until its packages and its page are those of the new commit. Git ignores it. */
const notReady = ({ checkout }: Machine): string => join(checkout, ".factorify/not-ready");

/** Whether an update was cut off, as when the machine went down, before the checkout was ready for the commit it is at. */
export const wasCutOff = (machine: Machine) => isThere(notReady(machine));

/** Says that the packages and the page are those of the commit that the checkout is at. */
export const markReady = (machine: Machine) => Effect.ignore(removeFile(notReady(machine)));

/** Takes the branch and its files to another commit. Git refuses when that would overwrite a change. */
export const moveTo = (machine: Machine, commit: string) =>
  Effect.andThen(writeFile(notReady(machine), commit), git(machine, "Changing to the other version", "reset", "--keep", "--quiet", commit));

/** Carries out an update of the checkout, unless another one is under way: two at once would take each other's files away. */
export const oneAtATime = <A, E, R>(machine: Machine, update: Effect.Effect<A, E, R>) => {
  const note = join(machine.checkout, ".factorify/updating");
  const take = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // It fails when the note is there.
    const write = fs.writeFileString(note, String(process.pid), { flag: "wx" });
    yield* fs.makeDirectory(dirname(note), { recursive: true });
    if (yield* fs.exists(note)) {
      const pid = yield* fs.readFileString(note);
      const { stdout } = yield* machine.run("ps", ["-p", pid, "-o", "command="]);
      if (stdout.includes("factorify-cli.ts update")) return yield* refuse(`Another update of ${machine.checkout} is under way. Wait until it has ended, or stop it: kill -INT ${pid}`);
      // That one was cut off.
      yield* fs.remove(note, { force: true });
    }
    yield* write;
    return fs;
  }).pipe(Effect.catchTag("PlatformError", ({ message }) => Effect.fail(refuse(message))));
  return Effect.acquireUseRelease(take, () => update, (fs) => Effect.ignore(fs.remove(note, { force: true })));
};

/** The pnpm that the checkout names, through corepack. Newer versions of Node come without that. */
const pnpm = Effect.fnUntraced(function* (machine: Machine, what: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) {
  // In CI pnpm asks nothing, and nobody would answer here either.
  const options = { cwd: machine.checkout, env: { CI: "true", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", ...env } };
  const ran = yield* machine.run("corepack", ["pnpm", ...args], options);
  return yield* ran.exitCode === 127 ? mustRun(machine, what, "pnpm", args, options) : answerOf(what, ran);
});

export const installPackages = (machine: Machine) => pnpm(machine, "Installing the packages", ["install", "--frozen-lockfile"]);

const PAGE = "apps/workbench/dist";
/** Where the next page waits, and the last one goes. Git ignores both. */
const NEXT_PAGE = ".factorify/next-page";
const LAST_PAGE = ".factorify/last-page";

export const isPageBuilt = (machine: Machine) => isThere(join(machine.checkout, PAGE, "index.html"));

/** Builds the workbench's page aside, with the review pages of this folder of verticals: the one that is shown stays whole until `usePage`. */
export const buildPage = Effect.fnUntraced(function* ({ machine, print }: Pick<CommandContext, "machine" | "print">, verticals: string) {
  const what = "Building the workbench's page";
  print(verticals === verticalsOf(machine.checkout, {}) ? what : `${what}, with the review pages in ${verticals}`);
  const build = ["--filter", "@factorify/workbench", "build", "--outDir", join(machine.checkout, NEXT_PAGE), "--emptyOutDir"];
  return yield* pnpm(machine, what, build, { [VERTICALS_DIR]: verticals });
});

/** Shows the page that `buildPage` built. */
export const usePage = (machine: Machine) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const at = (folder: string) => join(machine.checkout, folder);
    yield* fs.remove(at(LAST_PAGE), { recursive: true, force: true });
    if (yield* fs.exists(at(PAGE))) yield* fs.rename(at(PAGE), at(LAST_PAGE));
    yield* fs.rename(at(NEXT_PAGE), at(PAGE));
    yield* fs.remove(at(LAST_PAGE), { recursive: true, force: true });
  }).pipe(Effect.mapError(({ message }) => refuse(`The workbench's new page could not be put in place: ${message}`)));
