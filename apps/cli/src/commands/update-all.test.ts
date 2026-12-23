/** Updating other machines. ssh runs what it is given as the CLI of another checkout, and rsync copies between two folders here. */
import { cpSync, existsSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { git, parseJson, tempDir, writeFiles } from "@factorify/testing/testing";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { runFactorifyCli } from "../factorify-cli";
import { runProgram, type RunOptions } from "../machine/machine";
import { factorifyRemote, makeMachine, pagePnpm, said, type StandInProgram } from "../machine/testing";

// Each test clones checkouts and starts services, which a busy machine takes a while over.
vi.setConfig({ testTimeout: 30_000 });

const MY_WORK = { name: "my-work", holds: ["factory films"], problems: [] };

/** Files below a folder, but for those that rsync was told to leave out. */
const filesIn = (folder: string, without: ReadonlyArray<string>, below = ""): ReadonlyArray<string> =>
  existsSync(folder)
    ? readdirSync(join(folder, below), { withFileTypes: true })
        .filter(({ name }) => !without.includes(name))
        .flatMap((entry) => (entry.isDirectory() ? filesIn(folder, without, join(below, entry.name)) : [join(below, entry.name)]))
    : [];

/** This machine, and others that it reaches over ssh by their name, each with a checkout of the same version. */
const setup = (settings = "") => {
  const remote = factorifyRemote({ "a.ts": "1" });
  const verticals = { ok: true };
  const node: StandInProgram = () => (verticals.ok ? said(JSON.stringify({ verticals: [MY_WORK] })) : said(JSON.stringify({ verticals: [{ ...MY_WORK, problems: ["verticals/my-work: factory films was skipped"] }] }), 1));
  /** A machine that ssh reaches, whose home has the checkout. */
  const other = () => {
    const home = tempDir();
    git(home, "clone", "--quiet", remote.remote, join(home, "factorify"));
    const { machine, ran } = makeMachine({ checkout: join(home, "factorify"), home, host: "big-box" }, { corepack: pagePnpm(), node });
    writeFiles(machine.checkout, { "apps/workbench/dist/index.html": "page" });
    return { machine, ran, head: () => git(machine.checkout, "rev-parse", "HEAD"), folder: machine.checkout };
  };
  const [studio, attic] = [other(), other()];
  const reached = new Map([["me@studio", studio], ["attic", attic]]);
  /** While this is so, a connection for the update itself is not there yet. */
  const line = { isSlow: false };
  const ssh: StandInProgram = (args, { onLine }: RunOptions) => {
    const [host = "", command = ""] = args.slice(-2);
    const at = reached.get(host);
    if (at === undefined) return said("", 255, `ssh: connect to host ${host} port 22: Connection refused`);
    expect(args.slice(0, -2)).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"]);
    if (command.startsWith("mkdir")) return runProgram("sh", ["-c", command], { env: { HOME: at.machine.home, PATH: "/usr/bin:/bin" } });
    const typed = /^exec "\$SHELL" -lc 'cd (\S+) && exec node --import tsx apps\/cli\/src\/factorify-cli\.ts (.+)'$/.exec(command);
    expect(typed?.[1]).toBe("~/factorify");
    if (line.isSlow && !command.includes("--check")) return Effect.never;
    return Effect.promise(async () => {
      const { exitCode, stdout, stderr } = await runFactorifyCli(typed?.[2]?.split(" ") ?? [], { machine: at.machine, env: {}, print: (line) => onLine?.(line) });
      for (const line of `${stdout}${stderr}`.trimEnd().split("\n")) onLine?.(line);
      return said(stdout.trimEnd(), exitCode, stderr.trimEnd());
    });
  };
  const rsync: StandInProgram = (args) => {
    const [source = "", destination = ""] = args.slice(-2);
    const [host = "", path = ""] = destination.split(":");
    const there = join(reached.get(host)?.machine.home ?? "", path);
    expect(args.slice(-4, -2)).toEqual(["-e", "ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4"]);
    const files = filesIn(source, args.flatMap((arg) => /^--exclude=(.+)$/.exec(arg)?.[1] ?? [])).filter((file) => {
      const [from, to] = [join(source, file), join(there, file)];
      if (!existsSync(to)) return true;
      return readFileSync(from, "utf8") !== readFileSync(to, "utf8") && !(args.includes("--update") && statSync(to).mtimeMs > statSync(from).mtimeMs);
    });
    if (!args.includes("-n")) for (const file of files) cpSync(join(source, file), join(there, file), { preserveTimestamps: true });
    return said([".d..t....|./", ...files.map((file) => `<f.st......|${file}`)].join("\n"));
  };
  const { machine, ran } = makeMachine({ checkout: remote.checkout(), host: "laptop" }, { ssh, rsync, node });
  writeFiles(machine.checkout, { "apps/workbench/dist/index.html": "page" });
  writeFiles(machine.home, {
    ".config/factorify/config.toml":
      settings || ['[[machines]]\nname = "studio"\nssh = "me@studio"\nfolder = "~/factorify"\nverticals = ["my-work"]', '[[machines]]\nname = "attic"\nssh = "attic"\nfolder = "~/factorify/"'].join("\n\n"),
  });
  /** The command under way: what it printed so far, and how it ends. */
  const updating = (...args: ReadonlyArray<string>) => {
    const stopping = new AbortController();
    const lines: Array<string> = [];
    const done = runFactorifyCli(["update", "--all", ...args], { machine, env: {}, print: (text) => void lines.push(text), stop: stopping.signal });
    return { lines, done, stop: () => stopping.abort() };
  };
  const update = async (...args: ReadonlyArray<string>) => {
    const { lines, done } = updating(...args);
    return { ...(await done), lines };
  };
  return { ...remote, machine, ran, updating, update, studio, attic, reached, verticals, line };
};

const version = (commit: string) => `1.4.0+${commit.slice(0, 7)}`;

describe("factorify update --all", { timeout: 30_000 }, () => {
  it("updates one machine after the other, with the verticals that are listed for each, and shows them all", async () => {
    const { first, publish, machine, update, studio, attic, ran } = setup();
    const newest = publish("second", { "a.ts": "2" });
    writeFiles(machine.checkout, { "verticals/my-work/index.ts": "mine", "verticals/my-work/prompts/a.md": "Write", "verticals/my-work/.env": "KEY=1", "verticals/my-work/node_modules/x/index.js": "" });
    const { exitCode, stdout, stderr, lines } = await update();
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(lines).toEqual([
      "studio: copied 2 files of verticals/my-work",
      `studio: From ${version(first)} to ${version(newest)}: 1 commit from origin/main.`,
      "studio: Installing the packages",
      "studio: Building the workbench's page",
      "studio: Checking the verticals",
      `studio: Updated to ${version(newest)}.`,
      "studio: Nothing was restarted, as no service here runs from this checkout.",
      "studio: ",
      `studio: To go back: pnpm factorify update --to ${first.slice(0, 12)}`,
      `attic: From ${version(first)} to ${version(newest)}: 1 commit from origin/main.`,
      "attic: Installing the packages",
      "attic: Building the workbench's page",
      "attic: Checking the verticals",
      `attic: Updated to ${version(newest)}.`,
      "attic: Nothing was restarted, as no service here runs from this checkout.",
      "attic: ",
      `attic: To go back: pnpm factorify update --to ${first.slice(0, 12)}`,
    ]);
    expect([studio.head(), attic.head()]).toEqual([newest, newest]);
    expect(filesIn(join(studio.folder, "verticals"), [])).toEqual(["my-work/index.ts", "my-work/prompts/a.md"]);
    expect(existsSync(join(attic.folder, "verticals"))).toBe(false);
    expect(stdout.split("\n")).toEqual([
      "  Machine       Version        Newest                         Page   Services",
      `  this machine  ${version(first)}  ${version(newest)}, 1 commit ahead  built  none`,
      `  studio        ${version(newest)}  this one                       built  none`,
      `  attic         ${version(newest)}  this one                       built  none`,
      "",
      "To update this machine: pnpm factorify update",
      "",
    ]);

    // What is up to date is left alone.
    ran.length = 0;
    const again = await update();
    expect(again).toMatchObject({ exitCode: 0, lines: ["studio: nothing is new", "attic: nothing is new"] });
    expect(ran.filter((command) => command.startsWith("ssh")).every((command) => command.includes("--check"))).toBe(true);
    // To go back is passed on, as is not to wait.
    await update("--to", first.slice(0, 12), "--now");
    expect(ran.at(-1)).toMatch(/update --check --json --to [0-9a-f]{12}'$/);
    expect(ran.some((command) => / update --to [0-9a-f]{12} --now'$/.test(command))).toBe(true);
    expect([studio.head(), attic.head()]).toEqual([first, first]);
  });

  it("goes on with the next machine when one cannot be updated, and says what is wrong with it", async () => {
    const { publish, machine, update, studio, attic, reached, first } = setup();
    const newest = publish("second", { "a.ts": "2" });
    writeFiles(machine.checkout, { "verticals/my-work/index.ts": "mine", "verticals/my-work/prompt.md": "mine" });
    writeFiles(studio.folder, { "verticals/my-work/index.ts": "edited there", "verticals/my-work/prompt.md": "older" });
    utimesSync(join(studio.folder, "verticals/my-work/index.ts"), new Date(), new Date(Date.now() + 60_000));
    utimesSync(join(studio.folder, "verticals/my-work/prompt.md"), new Date(), new Date(Date.now() - 60_000));
    const edited = await update();
    expect(edited.exitCode).toBe(1);
    expect(edited.stdout).toContain(
      "\n\n!!  studio: These files were edited there after they were copied. Bring the changes here, or remove them there:\n      verticals/my-work/index.ts\n",
    );
    expect([studio.head(), attic.head(), readFileSync(join(studio.folder, "verticals/my-work/prompt.md"), "utf8")]).toEqual([first, newest, "older"]);

    writeFiles(studio.folder, { "a.ts": "mine" });
    expect((await update()).stdout).toContain("!!  studio: These files have changes there. Commit them or undo them first: a.ts\n");
    reached.delete("me@studio");
    const gone = await update();
    expect(gone.exitCode).toBe(1);
    expect(gone.stdout).toContain("!!  studio: It does not answer over ssh:\n      ssh: connect to host me@studio port 22: Connection refused\n");
    expect(gone.lines).toEqual(["studio: It does not answer over ssh:\n      ssh: connect to host me@studio port 22: Connection refused", "attic: nothing is new"]);
  });

  // The next one found the same files on both machines, and said that nothing was new.
  it("remembers there that a vertical was copied, also when it is stopped before the update there begins", async () => {
    const { machine, updating, update, studio, line } = setup();
    writeFiles(machine.checkout, { "verticals/my-work/index.ts": "mine" });
    line.isSlow = true;
    const under = updating();
    await vi.waitFor(() => expect(under.lines).toEqual(["studio: copied 1 file of verticals/my-work"]), 10_000);
    under.stop();
    expect((await under.done).exitCode).toBe(130);
    line.isSlow = false;
    const changedThere = async () => parseJson((await update("--check", "--json")).stdout);
    expect(await changedThere()).toMatchObject({ machines: [{ name: "this machine" }, { name: "studio", check: { changedVerticals: ["my-work"], isCurrent: false } }, { name: "attic" }] });
    expect((await update()).lines).toEqual([`studio: Nothing is new: this is ${version(studio.head())}.`, "attic: nothing is new"]);
    expect(await changedThere()).toMatchObject({ machines: [{ name: "this machine" }, { name: "studio", check: { changedVerticals: [], isCurrent: true } }, { name: "attic" }] });
  });

  it("only looks with --check, and tells a script the same", async () => {
    const { first, publish, update, attic, reached, ran } = setup();
    const newest = publish("second", { "a.ts": "2" });
    reached.delete("me@studio");
    const look = await update("--check");
    expect(look).toMatchObject({ exitCode: 1, lines: [] });
    expect(look.stdout).toContain(`  attic         ${version(first)}  ${version(newest)}, 1 commit ahead  built  none\n`);
    expect(look.stdout).toContain("\n\nTo update them: pnpm factorify update --all\n");
    expect(attic.head()).toBe(first);
    expect(ran.some((command) => command.startsWith("rsync"))).toBe(false);
    expect(parseJson((await update("--check", "--json")).stdout)).toMatchObject({
      machines: [
        { name: "this machine", check: { host: "laptop", behind: 1 } },
        { name: "studio", trouble: "It does not answer over ssh:\n  ssh: connect to host me@studio port 22: Connection refused" },
        { name: "attic", check: { host: "big-box", behind: 1, isCurrent: false } },
      ],
    });
  });

  it("says what to type once on a machine whose version does not know this command", async () => {
    const { machine, update } = setup();
    const old = { ...machine, run: makeMachine({ checkout: machine.checkout }, { ssh: () => said("", 2, "Unknown factorify command: update --check --json") }).machine.run };
    const { stdout } = await runFactorifyCli(["update", "--all", "--check"], { machine: old, env: {} });
    expect(stdout).toContain(
      "!!  attic: Its version has no factorify update yet. Type this there, once:\n      cd ~/factorify && git pull --ff-only && corepack pnpm install --frozen-lockfile && pnpm factorify update\n",
    );
    expect((await update("--services", "worker")).stderr).toContain("--services does not go with --all");
  });

  it("copies nothing that does not load here", async () => {
    const { machine, update, verticals, studio } = setup();
    expect(await update()).toMatchObject({ exitCode: 1, stderr: `There is no verticals/my-work in ${machine.checkout}, which is to be copied to studio.\n` });
    writeFiles(machine.checkout, { "verticals/my-work/index.ts": "mine" });
    verticals.ok = false;
    expect(await update()).toMatchObject({ exitCode: 1, stderr: "verticals/my-work has a problem here, so it is copied nowhere:\n  verticals/my-work: factory films was skipped\n" });
    expect(existsSync(join(studio.folder, "verticals"))).toBe(false);
  });

  it.each<[string, string, string]>([
    ["no machine", "[retry]\nmax_attempts = 3", 'lists no machine to update. Add one like this:\n\n  [[machines]]\n  name = "builder"\n  ssh = "me@builder"\n  folder = "~/factorify"\n  verticals = ["my-work"]\n'],
    ["an option as a host", '[[machines]]\nname = "a"\nssh = "-oProxyCommand=x"\nfolder = "~/f"', 'The machine "a" has ssh = "-oProxyCommand=x". It takes a host, such as me@builder, and what else ssh needs goes in ~/.ssh/config.\n'],
    ["a folder that a shell would read", '[[machines]]\nname = "a"\nssh = "a"\nfolder = "~/f; x"', 'The machine "a" has folder = "~/f; x". It takes a path of letters, digits and . _ - /, which may start with ~/.\n'],
    ["a vertical outside its folder", '[[machines]]\nname = "a"\nssh = "a"\nfolder = "~/f"\nverticals = ["../x"]', 'The machine "a" has verticals = ["../x"]. They are names of folders in verticals/.\n'],
  ])("refuses settings with %s", async (_, settings, stderr) => {
    const refused = await setup(settings).update();
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(stderr);
  });

  it("types a command that a shell reads as it is meant", async () => {
    const { machine, ran, update } = setup();
    await update("--check", "--to", "origin/main");
    const command = ran.find((line) => line.startsWith("ssh"))?.split(" me@studio ")[1] ?? "";
    const home = tempDir();
    writeFiles(home, { "factorify/package.json": "{}", "bin/node": '#!/bin/sh\npwd\nfor each in "$@"; do echo "$each"; done\n' });
    const { stdout } = await Effect.runPromise(
      runProgram("sh", ["-c", `chmod +x ${home}/bin/node; ${command}`], { env: { HOME: home, SHELL: "/bin/sh", PATH: `${home}/bin:/usr/bin:/bin` } }),
    );
    expect(stdout.split("\n").slice(-9)).toEqual([join(home, "factorify"), "--import", "tsx", "apps/cli/src/factorify-cli.ts", "update", "--check", "--json", "--to", "origin/main"]);
    expect((await update("--to", "$(rm x)")).stderr).toContain("--to takes a commit, a branch or a tag");
    expect(machine.host).toBe("laptop");
  });
});
