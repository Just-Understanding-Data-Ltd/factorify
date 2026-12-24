import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git, writeFiles } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { CommandFailure } from "../commands/command";
import { buildPage, findTarget, installPackages, isPageBuilt, moveTo, readCheckout, tablesAt, usePage } from "./checkout";
import { attempt, factorifyRemote, makeMachine, said, type StandInProgram } from "./testing";

const setup = (programs: Readonly<Record<string, StandInProgram>> = {}) => {
  const remote = factorifyRemote({ "a.ts": "1" });
  const folder = remote.checkout();
  const { machine, ran } = makeMachine({ checkout: folder }, programs);
  const target = (to?: string) => attempt(findTarget(machine, to));
  const refusal = async (to?: string) => {
    const answer = await target(to);
    return answer instanceof CommandFailure ? answer.message : undefined;
  };
  return { ...remote, folder, machine, ran, target, refusal };
};

describe("where an update goes", () => {
  it("goes to what its branch follows, and back to a commit that was named", async () => {
    const { machine, folder, first, publish, target } = setup();
    expect(await target()).toEqual({ from: first, commit: first, behind: 0, name: "origin/main" });
    publish("second", { "a.ts": "2" });
    const newest = publish("third", { "a.ts": "3", "b.ts": "1" });
    expect(await target()).toEqual({ from: first, commit: newest, behind: 2, name: "origin/main" });

    await attempt(moveTo(machine, newest));
    expect([readFileSync(join(folder, "a.ts"), "utf8"), git(folder, "rev-parse", "HEAD")]).toEqual(["3", newest]);
    expect(await target()).toMatchObject({ commit: newest, behind: 0 });

    expect(await target(first.slice(0, 7))).toEqual({ from: newest, commit: first, behind: 0, name: first.slice(0, 7) });
    await attempt(moveTo(machine, first));
    expect([existsSync(join(folder, "b.ts")), git(folder, "branch", "--show-current")]).toEqual([false, "main"]);
    // It is still on its branch, so the next update goes forward again.
    expect(await target()).toMatchObject({ commit: newest, behind: 2 });
  });

  it("knows from a commit which tables of the database it knows", async () => {
    const { machine, first } = setup();
    expect(await attempt(tablesAt(machine, first))).toBeUndefined();
    // Here it is the real file, so that this fails when the number is written elsewhere or in another way.
    expect(await attempt(tablesAt({ ...machine, checkout: join(import.meta.dirname, "../../../..") }, "HEAD"))).toBeGreaterThan(0);
  });

  it("goes back without a connection, to a commit that is here", async () => {
    const { first, publish, folder, machine, remote, target, refusal } = setup();
    const newest = publish("second", { "a.ts": "2" });
    await target();
    await attempt(moveTo(machine, newest));
    rmSync(remote, { recursive: true });
    expect(await target(first)).toMatchObject({ commit: first });
    expect(await refusal("0123456")).toContain("Asking for newer commits failed:\n  fatal:");
    expect(await refusal()).toContain("Asking for newer commits failed:\n  fatal:");
    expect(git(folder, "rev-parse", "HEAD")).toBe(newest);
  });

  it("goes to a branch that only the remote has, by its name alone", async () => {
    const { first, publish, remote, folder, target, refusal } = setup();
    const newest = publish("second", { "a.ts": "2" });
    git(remote, "branch", "fix/lease", newest);
    expect(await target("fix/lease")).toEqual({ from: first, commit: newest, behind: 1, name: "origin/fix/lease" });
    expect(git(folder, "branch", "--format", "%(refname:short)")).toBe("main");
    expect(await refusal("fix/leash")).toBe('There is no commit "fix/leash" here, and none on the remote.');
  });

  it("stays where it is when it has commits that are not pushed yet", async () => {
    const { folder, publish, target, refusal } = setup();
    writeFiles(folder, { "mine.ts": "1" });
    git(folder, "add", ".");
    git(folder, "commit", "--quiet", "--message", "mine");
    const mine = git(folder, "rev-parse", "HEAD");
    expect(await target()).toMatchObject({ commit: mine, behind: 0 });

    expect(await refusal("HEAD~1")).toBe('1 commit of this checkout is on no remote, and going to "HEAD~1" would leave it behind. Push it first.');
    publish("second", { "a.ts": "2" });
    expect(await refusal()).toBe('"main" has 1 commit that origin/main does not have, and lacks 1 commit of it. Bring them together first, or say which commit to run: --to <commit>');
  });

  it.each<[string, ReadonlyArray<string>, string | undefined, string]>([
    ["is on no branch", ["checkout", "--quiet", "--detach"], undefined, "This checkout is on no branch, so nothing says what is newer. Say which commit to run: --to origin/main"],
    ["follows nothing", ["checkout", "--quiet", "-b", "mine", "--no-track"], undefined, 'The branch "mine" follows no branch of a remote, so nothing says what is newer. Say which commit to run: --to origin/main'],
    ["has no such commit", ["status"], "v9", 'There is no commit "v9" here, and none on the remote.'],
    ["was given an option", ["status"], "--hard", 'There is no commit "--hard" here, and none on the remote.'],
  ])("says what to do in a checkout that %s", async (_, change, to, message) => {
    const { folder, refusal } = setup();
    git(folder, ...change);
    expect(await refusal(to)).toBe(message);
  });

  it("goes nowhere while tracked files have changes, and names them", async () => {
    const { machine, folder } = setup();
    writeFiles(folder, { "notes.txt": "mine" });
    expect(await attempt(readCheckout(machine))).toMatchObject({ branch: "main", follows: "origin/main", changed: [] });
    writeFiles(folder, { "a.ts": "mine", "b.ts": "mine" });
    git(folder, "add", "b.ts");
    expect(await attempt(readCheckout(machine))).toMatchObject({ changed: ["a.ts", "b.ts"] });
  });

  it("is only for a checkout that git made", async () => {
    const { machine, folder } = setup();
    rmSync(join(folder, ".git"), { recursive: true });
    expect(await attempt(readCheckout(machine))).toMatchObject({ message: `${folder} was not made with git clone, so there is nothing to update it from.` });
  });
});

describe("getting a checkout ready", () => {
  it("installs with the pnpm that the checkout names, or the one there is where Node has no corepack", async () => {
    const asked = setup({ corepack: () => said("Done") });
    await attempt(installPackages(asked.machine));
    expect(asked.ran).toEqual(["corepack pnpm install --frozen-lockfile"]);

    const without = setup({ pnpm: () => said("", 1, "ERR_PNPM_OUTDATED_LOCKFILE") });
    expect(await attempt(installPackages(without.machine))).toMatchObject({ message: "Installing the packages failed:\n  ERR_PNPM_OUTDATED_LOCKFILE" });
    expect(without.ran).toEqual(["corepack pnpm install --frozen-lockfile", "pnpm install --frozen-lockfile"]);
  });

  it("builds the page beside the one that is shown, which stays until the new one is used", async () => {
    let page: string | undefined = "new";
    const { machine, folder } = setup({
      corepack: (args) => {
        const out = args[args.indexOf("--outDir") + 1] ?? "";
        if (page !== undefined) writeFiles(out, { "index.html": page });
        return page === undefined ? said("error during build", 1) : said();
      },
    });
    const shown = join(folder, "apps/workbench/dist/index.html");
    expect(await attempt(isPageBuilt(machine))).toBe(false);
    writeFiles(folder, { "apps/workbench/dist/index.html": "old", "apps/workbench/dist/old.js": "" });
    await attempt(buildPage({ machine, print: () => undefined }, folder));
    expect(readFileSync(shown, "utf8")).toBe("old");
    await attempt(usePage(machine));
    expect(readFileSync(shown, "utf8")).toBe("new");
    expect(existsSync(join(folder, "apps/workbench/dist/old.js"))).toBe(false);
    expect(await attempt(isPageBuilt(machine))).toBe(true);
    expect(git(folder, "status", "--porcelain")).toBe("");

    page = undefined;
    expect(await attempt(buildPage({ machine, print: () => undefined }, folder))).toMatchObject({ message: "Building the workbench's page failed:\n  error during build" });
    expect(readFileSync(shown, "utf8")).toBe("new");
  });
});
