/** Updating a machine whose control plane and worker are real, and answer over HTTP. Only pnpm and systemd are stand-ins. */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { closeWithTest, git, interceptFetch, must, parseJson, writeFiles } from "@factorify/testing/testing";
import { codeVersion } from "@factorify/config";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../machine/checkout";
import type { Machine } from "../machine/machine";
import { systemdFile } from "../machine/service-files";
import { carryOut, factorifyRemote, makeMachine, pagePnpm, said, type StandInProgram } from "../machine/testing";
import { cliOn, open } from "./testing";
import type { Vertical } from "./verticals";

// Each test clones checkouts and starts services, which a busy machine takes a while over.
vi.setConfig({ testTimeout: 30_000 });

const [PLANE, WORKER] = ["factorify-control-plane.service", "factorify-worker.service"];

interface Setup {
  /** Programs that do something else here than they do by default. */
  readonly programs?: Readonly<Record<string, StandInProgram>>;
  readonly about?: Partial<Machine>;
  /** What the code in the checkout says of its verticals. */
  readonly verticals?: (commit: string) => ReadonlyArray<Vertical> | undefined;
  /** The control plane has no place for copies of its database. */
  readonly noCopies?: true;
  /** Every workflow that a worker of that code has. */
  readonly workflows?: () => ReadonlyArray<string>;
}

/** The file that says which tables a version knows. */
const tables = (version: number) => ({ [MIGRATIONS]: `export const SCHEMA_VERSION = ${version};\n` });
const HOW_TO_RESTORE = "docs/ARCHITECTURE.md#going-back-after-an-update";

/** A machine with a checkout of the first version, whose control plane and worker run as services. */
const setup = async ({ programs = {}, about = {}, verticals = () => [], noCopies, workflows }: Setup = {}) => {
  const remote = factorifyRemote({ "a.ts": "1", ...tables(1) });
  const folder = remote.checkout();
  writeFiles(folder, { "apps/workbench/dist/index.html": "page 1" });
  const head = () => git(folder, "rev-parse", "HEAD");
  const webDistDir = join(folder, "apps/workbench/dist");
  let plane = await open({ version: codeVersion(folder), webDistDir });
  const { port } = plane.srv;
  const { dir, base } = plane;
  if (noCopies) writeFiles(dir, { backups: "a file" });
  const take = async () => (await plane.worker("w1", "studio", codeVersion(folder))).take();
  await plane.worker("w1", "studio", codeVersion(folder));

  /** What happened, in order, to the services and what the checkout was at. */
  const happened: Array<string> = [];
  const pids: Record<string, number> = { [PLANE]: 11, [WORKER]: 12 };
  const { machine, ran } = makeMachine(
    { checkout: folder, ...about },
    {
      corepack: (args, options) => {
        happened.push(args.includes("build") ? "build" : "install");
        return pagePnpm(() => `page of ${head()}`)(args, options);
      },
      node: (args) => {
        expect(args.slice(0, 4)).toEqual(["--import", "tsx", "apps/cli/src/factorify-cli.ts", "verticals"]);
        const found = verticals(head());
        return found ? said(JSON.stringify({ verticals: found, workflows: workflows?.() })) : said("", 2, "Unknown factorify command: verticals");
      },
      systemctl: ([, verb, id = ""]) => {
        if (verb === "show") return said(Object.entries(pids).map(([name, pid]) => `Id=${name}\nMainPID=${pid}`).join("\n\n"));
        happened.push(`${verb} ${id}`);
        setTimeout(() => {
          pids[id] = (pids[id] ?? 0) + 100;
          const version = codeVersion(folder);
          if (id === PLANE) void plane.close().then(async () => (plane = await open({ version, port, dir, webDistDir })));
          // Its process is there for a while before it registers.
          else setTimeout(() => void plane.worker("w1", "studio", version), 150);
        }, 10);
        return said();
      },
      journalctl: () => said("the end of the log"),
      ...programs,
    },
  );
  const envFile = (role: string) => join(machine.home, `${role}.env`);
  writeFiles("/", {
    [envFile("control-plane")]: `FACTORIFY_PORT=${port}\n`,
    [envFile("worker")]: `FACTORIFY_URL=${base}\nFACTORIFY_WORKER_ID=w1\n`,
  });
  const install = (id: string, role: "control-plane" | "worker", checkout = folder) =>
    writeFiles(machine.home, { [`.config/systemd/user/${id}`]: systemdFile({ role, checkout, envFile: envFile(role), node: "node", path: "/bin" }) });
  install(PLANE, "control-plane");
  install(WORKER, "worker");

  const { running: updating, cli: update } = cliOn(machine, {}, "update");
  const page = () => readFileSync(join(folder, "apps/workbench/dist/index.html"), "utf8");
  const statusOf = async () => /w1 \(studio\) +(\S+) +(\S+)/.exec((await plane.cli("status")).stdout)?.slice(1);
  return { ...remote, folder, head, take, happened, pids, machine, ran, install, updating, update, page, statusOf, base, plane: () => plane, push: (runId: string, title?: string) => plane.push(runId, title) };
};

/** Where the newest copy of the database is, from what was printed. */
const copyIn = (lines: ReadonlyArray<string>) => lines.flatMap((line) => /^Copied the database to (.+)$/.exec(line)?.[1] ?? []).at(-1) ?? "no copy";

describe("factorify update", { timeout: 30_000 }, () => {
  // @spec INV-DISPATCH-058, INV-DUR-054
  it("brings the checkout, the page and both services to the newest version, and says how to go back", async () => {
    const { first, publish, folder, head, update, happened, page, statusOf, base, push, plane } = await setup();
    await push("run_before");
    const newest = publish("second", { "a.ts": "2" });
    const { exitCode, stdout, stderr, lines } = await update();
    const [old, version] = [`1.4.0+${first.slice(0, 7)}`, `1.4.0+${newest.slice(0, 7)}`];
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(lines).toEqual([
      `From ${old} to ${version}: 1 commit from origin/main.`,
      `Services to restart: ${PLANE} and ${WORKER}.`,
      "Installing the packages",
      "Building the workbench's page",
      "Checking the verticals",
      "Letting w1 finish what it holds. Ctrl-C ends the update instead, and --now would not wait.",
      expect.stringMatching(/^Copied the database to .+\.db$/),
      `Restarting ${PLANE}`,
      `Restarting ${WORKER}`,
    ]);
    const copy = copyIn(lines);
    expect(stdout.split("\n")).toEqual([
      `Updated to ${version}.`,
      "",
      `Factorify ${version} at ${base}. The workbench's page is built.`,
      "",
      "Workers",
      `  w1 (studio)  online  ${version}  0 of 3 runs  article@1`,
      "",
      `To go back: pnpm factorify update --to ${first.slice(0, 12)}`,
      `That keeps the database as it is. The copy from before this update: ${copy}`,
      "",
    ]);
    const copied = closeWithTest(new DatabaseSync(copy, { readOnly: true }));
    expect(copied.prepare("SELECT id FROM factory_runs").all()).toEqual([{ id: "run_before" }]);
    expect(happened).toEqual(["install", "build", `restart ${PLANE}`, `restart ${WORKER}`]);
    expect([head(), page(), git(folder, "status", "--porcelain")]).toEqual([newest, `page of ${newest}`, ""]);

    // Going back is the same thing, the other way, and what happened since is kept.
    await push("run_after");
    happened.length = 0;
    expect(await update("--to", first.slice(0, 12))).toMatchObject({ exitCode: 0 });
    expect([head(), page(), await statusOf()]).toEqual([first, `page of ${first}`, ["online", old]]);
    expect((await plane().cli("runs", "list")).stdout).toMatch(/run_after[^]*run_before/);
  });

  // @spec INV-DUR-054
  it("says that going back needs the copy of the database when its tables are newer, before it stops anything", async () => {
    const { first, publish, head, update, happened, pids, statusOf } = await setup();
    const newest = publish("second", tables(2));
    const { stdout, lines } = await update();
    const copy = copyIn(lines);
    expect(stdout.split("\n").slice(-4)).toEqual([
      `To go back: pnpm factorify update --to ${first.slice(0, 12)}`,
      "The older version cannot open the database once it has been used with this one, so put back the copy from before this update first.",
      `The copy: ${copy}. How: ${HOW_TO_RESTORE}`,
      "",
    ]);

    happened.length = 0;
    const why = `1.4.0+${first.slice(0, 7)} knows the tables of the database up to version 1, and those that this one uses are of version 2, so its control plane would not start. Put back the copy of the database from before the update first: ${HOW_TO_RESTORE}`;
    expect(await update("--to", first)).toMatchObject({ exitCode: 1, lines: [], stderr: `${why}\nTo restart it all the same: --now\n` });
    expect([head(), happened, (await statusOf())?.[0]]).toEqual([newest, [], "online"]);
    // As when the new version never got as far as to change it.
    expect((await update("--to", first, "--now")).lines).toContain(why);
    expect(head()).toBe(first);

    // With the services stopped and the copy in its place, nothing is in the way.
    await update();
    for (const id of [PLANE, WORKER]) pids[id] = 0;
    expect(await update("--to", first)).toMatchObject({ exitCode: 0 });
    expect(head()).toBe(first);
  });

  // @spec INV-DUR-054
  it("has a copy from before the tables changed also when the control plane went down during the update and came back with the new version", async () => {
    const { first, publish, head, updating, take, push, machine } = await setup();
    const newest = publish("second", tables(2));
    await push("run_rivers");
    const run = await take();
    await run.start("write");
    const waits = updating();
    await vi.waitFor(() => expect(waits.lines.at(-1)).toContain("run_rivers"), 10_000);
    // Nothing but the code decides which tables a control plane makes, so the copy has to be there before the code is.
    const copy = copyIn(waits.lines);
    expect(existsSync(copy)).toBe(true);
    expect(waits.lines.indexOf(`Copied the database to ${copy}`)).toBeLessThan(waits.lines.indexOf("Installing the packages"));

    const ended = () => closeWithTest(new DatabaseSync(copy, { readOnly: true })).prepare("SELECT status FROM factory_runs").all();
    await carryOut(machine.run("systemctl", ["--user", "restart", PLANE]));
    await vi.waitFor(async () => expect((await updating("--check").done).stdout).toMatch(new RegExp(`${PLANE} +1\\.4\\.0\\+${newest.slice(0, 7)}`)), 10_000);
    await run.finish("write", { outcome: { ok: true, value: "x" } });
    await run.end();
    const { exitCode, stdout } = await waits.done;
    expect([exitCode, head(), ended()]).toEqual([0, newest, [{ status: "running" }]]);
    expect(stdout.split("\n").slice(-4)).toEqual([
      `To go back: pnpm factorify update --to ${first.slice(0, 12)}`,
      "The older version cannot open the database once it has been used with this one, so put back the copy from before this update first.",
      `The copy: ${copy}. How: ${HOW_TO_RESTORE}`,
      "",
    ]);
  });

  // @spec INV-DISPATCH-052
  it("says before it restarts anything which workflow versions open runs still need and no worker will have", async () => {
    let workflows = ["article@2"];
    const { push, take, publish, update, plane } = await setup({ workflows: () => workflows });
    await push("r1");
    await (await take()).askFor("approve");
    publish("second", { "a.ts": "2" });
    const line = "Warning: no worker will have article@1 after this, which 1 open run needs. Name that version in previousWorkflows of its factory until it is over.";
    const { exitCode, lines } = await update();
    expect(exitCode).toBe(0);
    expect(lines).toContain(line);
    expect(lines.indexOf(line)).toBeLessThan(lines.indexOf(`Restarting ${PLANE}`));

    workflows = ["article@2", "article@1"];
    publish("the old workflow is back", { "a.ts": "3" });
    expect((await update()).lines).not.toContain(line);

    workflows = ["article@2"];
    publish("a worker elsewhere has it", { "a.ts": "4" });
    await plane().worker("w2");
    expect((await update()).lines).not.toContain(line);
  });

  it("does nothing when nothing is new, and only what is missing when something is", async () => {
    const { first, folder, update, happened, install, pids, page } = await setup();
    const version = `1.4.0+${first.slice(0, 7)}`;
    const again = await update();
    expect(again).toMatchObject({ exitCode: 0, lines: [] });
    expect(again.stdout).toContain(`Nothing is new: this is ${version}.\n`);
    expect(again.stdout).toContain(`w1 (studio)  online  ${version}`);
    expect(happened).toEqual([]);

    rmSync(join(folder, "apps/workbench/dist"), { recursive: true });
    expect((await update()).stdout).toContain("Built the workbench's page.");
    expect([page(), happened]).toEqual([`page of ${first}`, ["install", "build"]]);

    // Somebody else's, and one that does not run, are named and left alone.
    happened.length = 0;
    install("factorify-other.service", "worker", "/opt/other");
    pids["factorify-other.service"] = 13;
    install("factorify-off.service", "worker");
    pids["factorify-off.service"] = 0;
    pids["factorify-script.service"] = 14;
    const named = await update("--services", "worker");
    expect(named.exitCode).toBe(0);
    expect(named.lines.slice(0, 5)).toEqual([
      `Services to restart: ${WORKER}.`,
      `Left alone: ${PLANE}, which was not asked for.`,
      "Left alone: factorify-off.service, which does not run.",
      "Left alone: factorify-other.service, which runs from /opt/other.",
      "Left alone: factorify-script.service, which runs nothing that is known to be Factorify.",
    ]);
    expect(happened).toEqual(["install", "build", `restart ${WORKER}`]);
    expect(await update("--services", "films,worker")).toMatchObject({
      exitCode: 1,
      stderr: 'There is no service "films" here. There are: control-plane, off, other, script and worker.\n',
    });
  });

  // @spec INV-DISPATCH-058, INV-DUR-054
  it("lets a worker finish what it holds, says what that is, and puts everything back when it is stopped meanwhile", async () => {
    const { first, publish, head, updating, update, take, push, happened, page, statusOf } = await setup();
    const newest = publish("second", { "a.ts": "2" });
    await push("run_rivers", "Rivers of Europe");
    const run = await take();
    await run.start("write");
    const stopped = updating();
    await vi.waitFor(() => expect(stopped.lines.at(-1)).toMatch(/^ {2}"Rivers of Europe" \(run_rivers\): "write" has run for .+ on w1 \(studio\)\.$/), 10_000);
    expect(stopped.lines.at(-2)).toBe("Letting w1 finish what it holds. Ctrl-C ends the update instead, and --now would not wait.");
    expect([head(), page(), await statusOf()]).toEqual([newest, "page 1", ["draining", `1.4.0+${first.slice(0, 7)}`]]);
    stopped.stop();
    expect(await stopped.done).toMatchObject({ exitCode: 130 });
    expect(stopped.lines.slice(-2)).toEqual([`Putting the checkout back to 1.4.0+${first.slice(0, 7)}`, "Everything is as it was, and nothing was restarted."]);
    expect([head(), page(), (await statusOf())?.[0]]).toEqual([first, "page 1", "online"]);
    expect(happened).toEqual(["install", "build", "install"]);
    expect((await update("--check")).stdout).toContain("The workbench's page is built.");

    const waits = updating();
    await vi.waitFor(() => expect(waits.lines.at(-1)).toContain("run_rivers"), 10_000);
    await run.finish("write", { outcome: { ok: true, value: "x" } });
    await run.end();
    expect((await waits.done).exitCode).toBe(0);
    expect(await statusOf()).toEqual(["online", `1.4.0+${newest.slice(0, 7)}`]);

    // Somebody who cannot wait, and may want the database back all the same.
    await push("run_next");
    const next = await take();
    await next.start("write");
    const now = await update("--now", "--to", first);
    expect([now.exitCode, head(), existsSync(copyIn(now.lines))]).toEqual([0, first, true]);
  });

  // @spec INV-DISPATCH-058
  it("lets a worker take runs again when the answer to its drain was lost", async () => {
    const { publish, update, happened, statusOf } = await setup();
    publish("second", { "a.ts": "2" });
    const { fetch } = globalThis;
    const lost: Array<number> = [];
    interceptFetch((url, init) => {
      if (!url.endsWith("/w1/drain")) return undefined;
      return fetch(url, init).then(({ status }) => {
        lost.push(status);
        throw new TypeError("fetch failed");
      });
    });
    expect((await update()).exitCode).toBe(1);
    expect(lost).toContain(200);
    expect([happened.filter((each) => each.startsWith("restart")), (await statusOf())?.[0]]).toEqual([[], "online"]);
  });

  // @spec INV-DISPATCH-058, INV-DUR-054
  it.each<[string, Setup, string, ReadonlyArray<string>]>([
    [
      "the packages cannot be installed",
      { programs: { corepack: (args) => (args.includes("install") ? said("", 1, "ERR_PNPM_OUTDATED_LOCKFILE") : said()) } },
      "Installing the packages failed:\n  ERR_PNPM_OUTDATED_LOCKFILE\n",
      ["The checkout is back, but its packages are not: Installing the packages failed:\n  ERR_PNPM_OUTDATED_LOCKFILE"],
    ],
    [
      "a vertical lost something",
      { verticals: (() => {
        let asked = 0;
        return () => [{ name: "news", holds: asked++ === 0 ? ["factory films", "rubric rb"] : ["rubric rb"], problems: ["verticals/news: factory films was skipped"] }];
      })() },
      "The new version does not take factory films of verticals/news:\n  verticals/news: factory films was skipped\n",
      ["Everything is as it was, and nothing was restarted."],
    ],
    [
      "no worker would start with the verticals",
      { workflows: () => ["film@1", "page@1", "film@1"] },
      "No worker starts with these: two workflows are film@1. Rename one, or raise its version.\n",
      ["Everything is as it was, and nothing was restarted."],
    ],
    [
      "the new code does not start",
      { programs: { node: () => said("", 1, "SyntaxError: Unexpected token") } },
      "The new version does not start:\n  SyntaxError: Unexpected token\n",
      ["Everything is as it was, and nothing was restarted."],
    ],
    [
      "no copy of the database can be made",
      { noCopies: true },
      expect.stringMatching(/^Local backup failed: .*EEXIST/),
      ["Everything is as it was, and nothing was restarted."],
    ],
  ])("puts the checkout back when %s", async (_, options, stderr, last) => {
    const { first, publish, head, update, happened, page, statusOf } = await setup(options);
    publish("second", { "a.ts": "2" });
    const failed = await update();
    expect(failed).toMatchObject({ exitCode: 1, stderr });
    expect(failed.lines.slice(-last.length)).toEqual(last);
    expect([head(), page(), (await statusOf())?.[0]]).toEqual([first, "page 1", "online"]);
    expect(happened.filter((each) => each.startsWith("restart"))).toEqual([]);
  });

  it("restarts the services for verticals that were changed, also after an update that did not get that far", async () => {
    const problem = { name: "news", holds: ["rubric rb"], problems: ["verticals/news: factory films was skipped"] };
    let news: Vertical = problem;
    const { folder, update, happened } = await setup({ verticals: () => [news, { ...problem, name: "old" }] });
    expect(await update("--verticals", "news")).toMatchObject({ exitCode: 1, stderr: `There is no verticals/news in ${folder}.\n` });
    writeFiles(folder, { "verticals/news/index.mjs": "", "verticals/old/index.mjs": "" });
    const failed = await update("--verticals", "news");
    expect(failed).toMatchObject({ exitCode: 1, stderr: "verticals/news has a problem:\n  verticals/news: factory films was skipped\n" });
    expect(failed.lines.at(-1)).toBe("Everything is as it was, and nothing was restarted.");
    expect((await update("--check")).stdout).toContain("verticals/news was changed, and the services were not restarted since.\n");

    news = { ...problem, problems: [] };
    happened.length = 0;
    const done = await update();
    expect(done.exitCode).toBe(0);
    // This one was like that before.
    expect(done.lines).toContain("  verticals/news: factory films was skipped");
    expect(happened).toEqual(["install", "build", `restart ${PLANE}`, `restart ${WORKER}`]);
    expect((await update("--check")).exitCode).toBe(0);
  });

  it("checks verticals that were changed also where there is no service to restart", async () => {
    const problem = { name: "news", holds: ["rubric rb"], problems: ["verticals/news: factory films was skipped"] };
    let news: Vertical = problem;
    const { folder, update, happened, pids } = await setup({ verticals: () => [news, { name: "old", holds: [], problems: ["verticals/old: it does not load"] }] });
    for (const id of [PLANE, WORKER]) pids[id] = 0;
    writeFiles(folder, { "verticals/news/index.mjs": "", "verticals/old/index.mjs": "" });
    expect(await update("--verticals", "news")).toMatchObject({ exitCode: 1, stderr: "verticals/news has a problem:\n  verticals/news: factory films was skipped\n" });
    expect((await update("--check")).stdout).toContain("verticals/news was changed, and the services were not restarted since.\n");

    news = { ...problem, problems: [] };
    const checked = await update("--verticals", "news");
    expect([checked.exitCode, checked.stdout.split(":")[0]]).toEqual([0, "Nothing is new"]);
    expect([(await update("--check")).exitCode, happened]).toEqual([0, []]);
  });

  it("changes nothing that somebody changed, and restarts nothing that it cannot ask", async () => {
    const { folder, publish, head, first, update, happened, plane } = await setup();
    publish("second", { "a.ts": "2" });
    writeFiles(folder, { "a.ts": "mine" });
    expect(await update()).toMatchObject({ exitCode: 1, stderr: `These files in ${folder} have changes, which an update would lose. Commit them or undo them first:\n  a.ts\n` });
    git(folder, "checkout", "--quiet", "a.ts");

    await plane().cli("cp", "workers.deregister", "--workerId", "w1");
    const { base } = plane();
    expect((await update()).stderr).toBe(`${WORKER} cannot be asked what it holds: ${base} has no worker "w1". Put that right, or restart it all the same: --now\n`);
    await plane().close();
    const away = await update();
    expect(away.exitCode).toBe(1);
    expect(away.stderr).toMatch(new RegExp(`^${PLANE} cannot be asked what it holds: No control plane answers at ${base} \\(.+\\)\\. .+: --now\\n$`));
    expect([head(), happened]).toEqual([first, []]);
  });

  it("does not start while another one is under way here, and is not kept back by one that was cut off", async () => {
    const other = { isThere: true };
    const { folder, publish, head, first, update, happened } = await setup({
      programs: { ps: (args) => (args.includes("4711") && other.isThere ? said("node --import tsx apps/cli/src/factorify-cli.ts update --now") : said("", 1)) },
    });
    const newest = publish("second", { "a.ts": "2" });
    writeFiles(folder, { ".factorify/updating": "4711" });
    expect(await update()).toMatchObject({ exitCode: 1, lines: [], stderr: `Another update of ${folder} is under way. Wait until it has ended, or stop it: kill -INT 4711\n` });
    expect([head(), happened, (await update("--check")).exitCode]).toEqual([first, [], 1]);
    other.isThere = false;
    expect((await update()).exitCode).toBe(0);
    expect([head(), existsSync(join(folder, ".factorify/updating"))]).toEqual([newest, false]);
  });

  // The services start by themselves with the machine, from the new code, so no version tells that something is missing.
  // @spec INV-DISPATCH-058
  it("finishes an update in which the machine went down, however many tries that takes", async () => {
    let pnpm: "never ends" | "fails" | "works" = "never ends";
    const { machine, publish, head, update, updating, happened, page } = await setup({
      programs: {
        corepack: (args, options) => (pnpm === "never ends" ? Effect.never : pnpm === "fails" ? said("", 1, "ERR_PNPM_FETCH") : pagePnpm(() => `page of ${head()}`)(args, options)),
      },
    });
    const newest = publish("second", { "a.ts": "2" });
    const cutOff = updating();
    await vi.waitFor(() => expect(cutOff.lines.at(-1)).toBe("Installing the packages"), 10_000);
    for (const id of [PLANE, WORKER]) {
      await carryOut(machine.run("systemctl", ["--user", "restart", id]));
      await vi.waitFor(async () => expect((await update("--check")).stdout).toMatch(new RegExp(`${id} +1\\.4\\.0\\+${newest.slice(0, 7)}`)), 10_000);
    }
    expect([head(), page()]).toEqual([newest, "page 1"]);

    pnpm = "fails";
    for (const _ of [1, 2]) {
      const check = await update("--check");
      expect([check.exitCode, check.stdout]).toEqual([1, expect.stringContaining("The workbench's page is not built.")]);
      expect(await update()).toMatchObject({ exitCode: 1, stderr: "Installing the packages failed:\n  ERR_PNPM_FETCH\n" });
    }
    pnpm = "works";
    happened.length = 0;
    const done = await update();
    expect([done.exitCode, done.lines[0]]).toEqual([0, "The last update was cut off, so this one finishes it."]);
    expect([page(), happened]).toEqual([`page of ${newest}`, [`restart ${PLANE}`, `restart ${WORKER}`]]);
    expect((await update("--check")).exitCode).toBe(0);
  });

  it("says why a service did not come back, and how to go back", async () => {
    const { first, publish, head, update } = await setup({ about: { patience: "300 millis" }, programs: { systemctl: ([, verb]) => said(verb === "show" ? `Id=${PLANE}\nMainPID=11` : "") } });
    const newest = publish("second", { "a.ts": "2" });
    const failed = await update();
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toBe(
      [
        `${PLANE} was started and is not there with 1.4.0+${newest.slice(0, 7)}. It has no new process.`,
        "The end of its log:",
        "  the end of the log",
        "",
        `To go back: pnpm factorify update --to ${first.slice(0, 12)} --now`,
        `That keeps the database as it is. The copy from before this update: ${copyIn(failed.lines)}`,
        "",
      ].join("\n"),
    );
    expect(head()).toBe(newest);
  });

  it("says what stands, and how to go on or back, when it is stopped while a service restarts", async () => {
    const { first, publish, updating } = await setup({ programs: { systemctl: ([, verb]) => said(verb === "show" ? `Id=${PLANE}\nMainPID=11` : "") } });
    publish("second", { "a.ts": "2" });
    const under = updating();
    await vi.waitFor(() => expect(under.lines.at(-1)).toBe(`Restarting ${PLANE}`), 20_000);
    under.stop();
    expect((await under.done).exitCode).toBe(130);
    expect(under.lines.at(-1)?.split("\n")).toEqual([
      "Stopped while the services were restarting, so some may still run the version before. To go on: pnpm factorify update",
      `To go back: pnpm factorify update --to ${first.slice(0, 12)} --now`,
      `That keeps the database as it is. The copy from before this update: ${copyIn(under.lines)}`,
    ]);
  });

  // @spec INV-DISPATCH-058
  it("lets a worker take runs again when the control plane before it did not come back", async () => {
    const { publish, update, statusOf } = await setup({
      about: { patience: "300 millis" },
      programs: { systemctl: ([, verb]) => said(verb === "show" ? `Id=${PLANE}\nMainPID=11\n\nId=${WORKER}\nMainPID=12` : "") },
    });
    publish("second", { "a.ts": "2" });
    const failed = await update();
    expect(failed.exitCode).toBe(1);
    expect(failed.lines).toContain("Letting w1 finish what it holds. Ctrl-C ends the update instead, and --now would not wait.");
    expect((await statusOf())?.[0]).toBe("online");
  });
});

describe("factorify update --check", { timeout: 30_000 }, () => {
  it("changes nothing, says what is behind, and ends with 1 when something is", async () => {
    const { first, publish, folder, head, update, happened, install, pids } = await setup();
    const [version, exists] = [`1.4.0+${first.slice(0, 7)}`, existsSync(join(folder, "apps/workbench/dist/index.html"))];
    expect(exists).toBe(true);
    expect(await update("--check")).toMatchObject({
      exitCode: 0,
      stdout: [`This checkout is at ${version}. Nothing is newer on origin/main.`, "The workbench's page is built.", "", "Services", `  ${PLANE}  ${version}`, `  ${WORKER}         ${version}`, ""].join("\n"),
    });
    const newest = publish("second", { "a.ts": "2" });
    rmSync(join(folder, "apps/workbench/dist"), { recursive: true });
    writeFiles(folder, { "a.ts": "mine" });
    install("factorify-other.service", "worker", "/opt/other");
    pids["factorify-other.service"] = 13;
    const behind = await update("--check");
    expect(behind.exitCode).toBe(1);
    expect(behind.stdout.split("\n")).toEqual([
      `This checkout is at ${version}.changed, 1 commit behind origin/main, which is at 1.4.0+${newest.slice(0, 7)}.`,
      "These files have changes, so an update would refuse: a.ts",
      "The workbench's page is not built.",
      "",
      "Services",
      `  ${PLANE}  ${version}`,
      `  ${WORKER}         ${version}`,
      "  factorify-other.service          left alone: it runs from /opt/other",
      "",
      "To update: pnpm factorify update",
      "",
    ]);
    expect(parseJson((await update("--check", "--json")).stdout)).toEqual({
      host: "studio",
      version: `${version}.changed`,
      newest: `1.4.0+${newest.slice(0, 7)}`,
      behind: 1,
      changed: ["a.ts"],
      pageBuilt: false,
      changedVerticals: [],
      services: [
        { id: PLANE, version, isCurrent: false },
        { id: WORKER, version, isCurrent: false },
        { id: "factorify-other.service", note: "left alone: it runs from /opt/other" },
      ],
      isCurrent: false,
    });
    expect([head(), happened]).toEqual([first, []]);
  });

  it("is asked for JSON only when it checks", async () => {
    const { update } = await setup();
    expect(await update("--json")).toMatchObject({ exitCode: 2 });
    expect(must((await update("--json")).stderr.split("\n")[0], "a reason")).toBe("--json goes with --check");
  });
});
