/** Installing on a machine whose control plane and workers are real, and answer over HTTP. Only pnpm and systemd are stand-ins. */
import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { codeVersion } from "@factorify/config";
import { postJson } from "@factorify/control-plane/testing";
import { freePort, git, must, tempDir, writeFiles } from "@factorify/testing/testing";
import { describe, expect, it, vi } from "vitest";
import { runFactorifyCli } from "../factorify-cli";
import type { Machine } from "../machine/machine";
import type { Settings } from "../machine/processes";
import { readServiceFile } from "../machine/service-files";
import { factorifyRemote, makeMachine, pagePnpm, said, type StandInProgram } from "../machine/testing";
import { cliOn, inAMoment, open } from "./testing";

const PLANE = "factorify-control-plane.service";
const WORKER_TOKEN = "worker-token-of-this-test";
const OPERATOR_TOKEN = "operator-token-of-this-test";

interface Setup {
  /** The shell's settings. */
  readonly env?: Settings;
  readonly about?: Partial<Machine>;
  readonly programs?: Readonly<Record<string, StandInProgram>>;
}

/** A machine with a new checkout and nothing else. systemd starts what the files that it is given say. */
const setup = async ({ env = {}, about = {}, programs = {} }: Setup = {}) => {
  const folder = factorifyRemote({ "a.ts": "1" }).checkout();
  const version = codeVersion(folder);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const pids: Record<string, number> = {};
  const stops: Record<string, () => Promise<void>> = {};
  let nextPid = 11;

  /** Does what the service's program does with its settings. */
  const start = async (id: string) => {
    const { role, envFile } = must(readServiceFile(readFileSync(join(machine.home, ".config/systemd/user", id), "utf8")), "a file of ours");
    const settings = parseEnv(readFileSync(envFile, "utf8"));
    pids[id] = nextPid++;
    if (role === "control-plane") {
      const plane = await open({
        version,
        port: Number(settings["FACTORIFY_PORT"]),
        webDistDir: join(folder, "apps/workbench/dist"),
        ...(settings["FACTORIFY_WORKER_TOKEN"] ? { workerBearerToken: settings["FACTORIFY_WORKER_TOKEN"] } : {}),
        ...(settings["FACTORIFY_OPERATOR_TOKEN"] ? { operatorToken: settings["FACTORIFY_OPERATOR_TOKEN"] } : {}),
      });
      stops[id] = plane.close;
      return;
    }
    const name = settings["FACTORIFY_WORKER_NAME"];
    const workerId = `worker-studio${name === undefined ? "" : `-${name}`}`;
    const post = (path: string, body: object) => postJson(`${settings["FACTORIFY_CONTROL_PLANE_URL"]}/v1/workers/${path}`, body, { Authorization: `Bearer ${settings["FACTORIFY_WORKER_TOKEN"] ?? ""}` });
    await post("register", { workerId, hostSlug: "studio", name: workerId, capabilities: [], workflows: ["article@1"], maxConcurrency: 3, version });
    stops[id] = async () => {
      await post(`${workerId}/deregister`, {});
    };
  };

  const { machine, ran } = makeMachine(
    { checkout: folder, ...about },
    {
      corepack: pagePnpm(),
      sh: () => said("/usr/local/bin/node"),
      systemctl: ([, verb, ...rest]) => {
        const id = rest.at(-1) ?? "";
        if (verb === "show") return said(Object.entries(pids).map(([name, pid]) => `Id=${name}\nMainPID=${pid}`).join("\n\n"));
        if (verb === "enable") setTimeout(() => void start(id), 10);
        if (verb === "disable") {
          delete pids[id];
          // A worker that cannot say that it stops, stops all the same.
          stops[id]?.().catch(() => undefined);
        }
        return said();
      },
      journalctl: () => said("Error: the operator token is too short"),
      loginctl: () => said("yes"),
      ...programs,
    },
  );
  const { running, cli } = cliOn(machine, { PATH: `${folder}/node_modules/.bin:/usr/local/bin:/usr/bin:/usr/local/bin`, ...env });
  const at = (path: string) => join(machine.home, path);
  const read = (path: string) => readFileSync(at(path), "utf8");
  /** Every file in this machine's home folder. */
  const files = () => readdirSync(machine.home, { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [entry.name] : []));
  return { folder, version, port, base, machine, ran, running, cli, at, read, files, pids };
};

describe("factorify install", () => {
  it("installs a control plane, and then a worker, from what is typed and what the shell has", async () => {
    const env = { FACTORIFY_WORKER_TOKEN: WORKER_TOKEN, FACTORIFY_OPERATOR_TOKEN: OPERATOR_TOKEN, RESEND_API_KEY: "a key # of mine", ELEVENLABS_API_KEY: "sound" };
    const { folder, version, port, base, cli, at, read, files } = await setup({ env });
    const planeEnv = at(".config/factorify/control-plane.env");
    const plane = await cli("install", "control-plane", "--port", String(port));
    expect(plane).toMatchObject({ exitCode: 0, stderr: "" });
    expect(plane.lines).toEqual([
      "Building the workbench's page",
      `Wrote its settings to ${planeEnv}, which only you can read: FACTORIFY_PORT, FACTORIFY_OPERATOR_TOKEN, RESEND_API_KEY and FACTORIFY_WORKER_TOKEN.`,
      `Starting ${PLANE}`,
    ]);
    expect(plane.stdout.split("\n")).toEqual([
      `${PLANE} is installed. It starts by itself when you log in, and again whenever it ends.`,
      "",
      `Factorify ${version} at ${base}. The workbench's page is built.`,
      "",
      "Workers",
      "  None is registered. Start one: pnpm factorify worker start",
      "",
      `  Settings  ${planeEnv}`,
      `  Database  ${at(".local/state/factorify/factorify.db")}`,
      `  Restart   systemctl --user restart ${PLANE}`,
      `  Log       journalctl --user --follow --unit ${PLANE}`,
      "  Update    pnpm factorify update",
      "  Remove    pnpm factorify uninstall control-plane",
      "",
    ]);
    expect(parseEnv(read(".config/factorify/control-plane.env"))).toEqual({
      FACTORIFY_PORT: String(port),
      FACTORIFY_OPERATOR_TOKEN: OPERATOR_TOKEN,
      FACTORIFY_WORKER_TOKEN: WORKER_TOKEN,
      RESEND_API_KEY: "a key # of mine",
    });
    const unit = read(`.config/systemd/user/${PLANE}`);
    expect(unit).toContain(`WorkingDirectory=${folder}\nEnvironment=PATH=/usr/local/bin:/usr/bin\nExecStart=/usr/local/bin/node --env-file=${planeEnv} --import tsx apps/control-plane/src/index.ts\n`);

    // The worker gets what it needs, which the operator's token is not.
    const worker = await cli("install", "worker", "--name", "films", "--url", base, "--queues", "agent=1");
    expect(worker).toMatchObject({ exitCode: 0, stderr: "" });
    expect(worker.lines).toEqual([
      `Wrote its settings to ${at(".config/factorify/worker-films.env")}, which only you can read: FACTORIFY_CONTROL_PLANE_URL, FACTORIFY_QUEUES, FACTORIFY_WORKER_NAME, ELEVENLABS_API_KEY and FACTORIFY_WORKER_TOKEN.`,
      "Starting factorify-worker-films.service",
    ]);
    expect(worker.stdout).toContain(`\nWorkers\n  worker-studio-films (studio)  online  ${version}  0 of 3 runs  article@1\n`);
    expect(worker.stdout).toContain("  Remove    pnpm factorify uninstall worker --name films\n");
    expect(parseEnv(read(".config/factorify/worker-films.env"))).toEqual({
      FACTORIFY_CONTROL_PLANE_URL: base,
      FACTORIFY_QUEUES: "agent=1",
      FACTORIFY_WORKER_NAME: "films",
      FACTORIFY_WORKER_TOKEN: WORKER_TOKEN,
      ELEVENLABS_API_KEY: "sound",
    });
    for (const text of [unit, read(".config/systemd/user/factorify-worker-films.service"), plane.stdout, worker.stdout, ...plane.lines, ...worker.lines]) {
      expect(text).not.toMatch(/token-of-this-test|of mine|sound/);
    }

    // A second time there is something in the way, and nothing changes.
    const before = files();
    expect((await cli("install", "worker", "--name", "Films", "--url", base)).stderr).toBe(
      `There is a factorify-worker-films.service already: ${at(".config/systemd/user/factorify-worker-films.service")}. pnpm factorify update brings it to the newest version, and pnpm factorify uninstall worker --name films removes it.\n`,
    );
    expect(files()).toEqual(before);
  }, 20_000);

  it("uses settings that are there already as they are, and the database that this checkout made", async () => {
    const { folder, port, base, cli, at, read } = await setup({ env: { FACTORIFY_OPERATOR_TOKEN: OPERATOR_TOKEN } });
    const text = `# Mine\nFACTORIFY_PORT=${port}\n`;
    writeFiles(at(""), { ".config/factorify/control-plane.env": text });
    chmodSync(at(".config/factorify/control-plane.env"), 0o644);
    expect((await cli("install", "control-plane", "--port", "4999")).stderr).toBe(
      `${at(".config/factorify/control-plane.env")} is there already and is used as it is, but it does not say FACTORIFY_PORT=4999. Change it there, or leave --port out.\n`,
    );
    const plane = await cli("install", "control-plane", "--port", String(port));
    expect(plane).toMatchObject({ exitCode: 0 });
    expect(plane.lines).toEqual([
      `Its settings are in ${at(".config/factorify/control-plane.env")} already, and stay as they are.`,
      `Others on this machine can read them. To stop that: chmod 600 ${at(".config/factorify/control-plane.env")}`,
      "Building the workbench's page",
      `Starting ${PLANE}`,
    ]);
    expect(read(".config/factorify/control-plane.env")).toBe(text);

    // What `pnpm factorify:local` has kept so far is not lost sight of.
    const other = await setup();
    writeFiles(other.folder, { ".factorify/local.db": "" });
    expect((await other.cli("install", "control-plane", "--port", String(other.port))).stdout).toContain(`  Database  ${join(other.folder, ".factorify/local.db")}\n`);
    expect(parseEnv(other.read(".config/factorify/control-plane.env"))).toEqual({ FACTORIFY_PORT: String(other.port), FACTORIFY_SQLITE_PATH: join(other.folder, ".factorify/local.db") });
    expect([folder, base]).not.toContain(other.folder);
  }, 20_000);

  it("builds the page with the review pages of its settings, whatever the shell says", async () => {
    const verticals = tempDir();
    const built: Array<string | undefined> = [];
    const { port, cli, at } = await setup({
      env: { FACTORIFY_VERTICALS_DIR: "/elsewhere" },
      programs: { corepack: pagePnpm((from) => (built.push(from), "page")) },
    });
    writeFiles(at(""), { ".config/factorify/control-plane.env": `FACTORIFY_PORT=${port}\nFACTORIFY_VERTICALS_DIR=${verticals}\n` });
    expect((await cli("install", "control-plane")).lines).toContain(`Building the workbench's page, with the review pages in ${verticals}`);
    expect(built).toEqual([verticals]);
  }, 20_000);

  it.each<[string, Setup, (machine: Awaited<ReturnType<typeof setup>>) => Promise<ReadonlyArray<string>> | ReadonlyArray<string>, RegExp]>([
    ["there is neither launchd nor systemd", { about: { platform: "win32" } }, () => ["worker"], /^There is no launchd or systemd here to keep it running\. Start it yourself: pnpm factorify worker start\n$/],
    ["systemd does not answer", { programs: { systemctl: () => said("", 1, "Failed to connect to bus") } }, () => ["control-plane"], /^Asking systemd for its services failed:\n {2}Failed to connect to bus\n$/],
    ["systemd is not there", { programs: { systemctl: () => said("", 127) } }, () => ["control-plane"], /^There is no launchd or systemd here to keep it running\. Start it yourself: pnpm factorify:local\n$/],
    ["its port is taken", {}, async ({ port }) => (await open({ port }), ["control-plane", "--port", String(port)]), /^Something answers at http:\/\/127\.0\.0\.1:\d+ already\. Stop it, or give this one another port: --port <port>\n$/],
    ["no control plane answers the worker", {}, ({ base }) => ["worker", "--url", base], /^No control plane answers at http:\/\/127\.0\.0\.1:\d+ \(.+\)\. Start it first, or say where it is: --url <url>\n$/],
    [
      "the control plane asks for a token that the worker does not have",
      {},
      async ({ port, base }) => (await open({ port, workerBearerToken: WORKER_TOKEN, operatorToken: OPERATOR_TOKEN }), ["worker", "--url", base]),
      /^http:\/\/127\.0\.0\.1:\d+ asks for a worker's token\. Set FACTORIFY_WORKER_TOKEN in this shell to the one that it was started with, or to one from: pnpm factorify cp serviceAccounts\.create --name <name> --role worker\n$/,
    ],
    [
      "the control plane has a worker of that name, on this machine or another",
      {},
      async ({ port, base }) => {
        await (await open({ port })).worker("worker-studio-films");
        return ["worker", "--url", base, "--name", "films"];
      },
      /^http:\/\/127\.0\.0\.1:\d+ has a worker worker-studio-films already, which is online\. Give this one a name of its own: --name <name>\n$/,
    ],
  ])("refuses before anything is written when %s", async (_, options, argv, stderr) => {
    const machine = await setup(options);
    const failed = await machine.cli("install", ...(await argv(machine)));
    expect(failed).toMatchObject({ exitCode: 1, lines: [] });
    expect(failed.stderr).toMatch(stderr);
    expect([machine.files(), existsSync(join(machine.folder, "apps/workbench/dist"))]).toEqual([[], false]);
  });

  it("refuses in a worktree, which goes when its work is done", async () => {
    const { folder, machine } = await setup();
    git(folder, "worktree", "add", "--quiet", join(machine.home, "linked"));
    const refused = await runFactorifyCli(["install", "worker"], { machine: { ...machine, checkout: join(machine.home, "linked") }, env: {} });
    expect(refused).toMatchObject({ exitCode: 1, stderr: `${join(machine.home, "linked")} is a worktree, which is removed when its work is done. Install from the main checkout.\n` });
  });

  it.each([
    [["films"], "Say which: control-plane or worker"],
    [["control-plane", "--url", "http://x"], "--url goes with a worker"],
    [["worker", "--port", "4999"], "--port goes with the control plane"],
    [["control-plane", "--port", "many"], "--port takes a number from 1 to 65535"],
    [["worker", "--name", "../films"], "--name takes letters, digits and dashes"],
    [["worker", "--url", "studio"], "--url takes an address like http://127.0.0.1:4310"],
    [["worker", "--queues", "agent=none"], "--queues: "],
  ])("says what is wrong with %j", async (argv, message) => {
    const { exitCode, stderr } = await runFactorifyCli(["install", ...argv], { env: {} });
    expect(exitCode).toBe(2);
    expect(stderr.startsWith(message)).toBe(true);
    expect(stderr).toContain("Usage: factorify install");
  });

  it("shows the end of the log of a service that does not come up, and leaves it to be put right", async () => {
    const { port, cli, at, files } = await setup({ about: { patience: "300 millis" }, programs: { systemctl: ([, verb]) => said(verb === "show" ? `Id=${PLANE}\nMainPID=11` : ""), loginctl: () => said("no") } });
    const failed = await cli("install", "control-plane", "--port", String(port));
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toMatch(/^factorify-control-plane\.service was started and is not there with 1\.4\.0\+\w{7}\. No control plane answers at .+\nThe end of its log:\n {2}Error: the operator token is too short\n\n/);
    expect(failed.stderr.split("\n\n")[1]).toBe(
      `It stays installed, and is started again whenever it ends. Put its settings right in ${at(".config/factorify/control-plane.env")}, or remove it: pnpm factorify uninstall control-plane\n`,
    );
    expect(files().sort()).toEqual(["control-plane.env", PLANE]);
  });

  it("says that the service stays when it is stopped while that comes up", async () => {
    const { port, running, files } = await setup({ programs: { systemctl: ([, verb]) => said(verb === "show" ? `Id=${PLANE}\nMainPID=11` : "") } });
    const under = running("install", "control-plane", "--port", String(port));
    await vi.waitFor(() => expect(files().sort()).toEqual(["control-plane.env", PLANE]), 10_000);
    under.stop();
    expect((await under.done).exitCode).toBe(130);
    expect(under.lines.at(-1)).toBe(`${PLANE} stays installed, and is started again whenever it ends. To remove it: pnpm factorify uninstall control-plane`);
  });

  it("says that a service ends when its user logs out, where that is so", async () => {
    const { port, cli } = await setup({ programs: { loginctl: () => said("no") } });
    expect((await cli("install", "control-plane", "--port", String(port))).stdout).toContain("It stops when you log out. To keep it running: loginctl enable-linger\n");
  });
});

describe("factorify uninstall", () => {
  const installed = async (options?: Setup) => {
    const machine = await setup(options);
    await machine.cli("install", "control-plane", "--port", String(machine.port));
    await machine.cli("install", "worker", "--url", machine.base);
    const cp = (...argv: ReadonlyArray<string>) => runFactorifyCli(argv, { baseUrl: machine.base });
    const push = (runId: string) => postJson(`${machine.base}/v1/queues/default/push`, { factoryId: "example-editorial", items: [{ runId, title: "Rivers of Europe", payloadJson: "{}" }] });
    const worker = (path: string, body: object) => postJson(`${machine.base}/v1/workers/worker-studio/${path}`, body);
    return { ...machine, cp, push, worker };
  };

  it("lets the worker finish what it holds, and removes only the service", async () => {
    const { running, cli, push, worker, cp, files, at, pids } = await installed();
    await push("run_rivers");
    await worker("claim", {});
    await worker("start-step", { runId: "run_rivers", attempt: 1, name: "write", kind: "step" });

    // Somebody who does not want to wait after all.
    const stopped = running("uninstall", "worker");
    await vi.waitFor(() => expect(stopped.lines).toHaveLength(2), 10_000);
    expect(stopped.lines.map(inAMoment)).toEqual(["Letting worker-studio finish what it holds. --now would not wait.", expect.stringContaining('"Rivers of Europe" (run_rivers): "write" has run for a moment')]);
    stopped.stop();
    expect((await stopped.done).exitCode).toBe(130);
    expect((await cp("status")).stdout).toMatch(/worker-studio \(studio\) +online/);
    expect(Object.keys(pids)).toEqual([PLANE, "factorify-worker.service"]);

    const waits = running("uninstall", "worker");
    await vi.waitFor(() => expect(waits.lines).toHaveLength(2), 10_000);
    await worker("finish-step", { runId: "run_rivers", attempt: 1, name: "write", kind: "step", durationMs: 1, outcome: { ok: true, value: "x" } });
    await worker("finish-run", { runId: "run_rivers", attempt: 1, outcome: { ok: true, value: "x" } });
    expect(await waits.done).toMatchObject({ exitCode: 0, stdout: `Removed factorify-worker.service. Its settings stay in ${at(".config/factorify/worker.env")}.\n` });
    expect(files().sort()).toEqual(["control-plane.env", PLANE, "worker.env"]);

    const plane = await cli("uninstall", "control-plane");
    expect(plane).toMatchObject({
      exitCode: 0,
      stdout: `Removed ${PLANE}. Its settings stay in ${at(".config/factorify/control-plane.env")}, and its database in ${at(".local/state/factorify/factorify.db")}.\n`,
    });
    expect([files().sort(), Object.keys(pids)]).toEqual([["control-plane.env", "worker.env"], []]);
    expect((await cli("uninstall", "control-plane")).stderr).toBe(`There is no ${PLANE} here.\n`);
  }, 20_000);

  it("says that the worker still takes no runs when it is stopped, and the control plane is away meanwhile", async () => {
    const { running, cli, push, worker, base } = await installed();
    await push("run_rivers");
    await worker("claim", {});
    const stopped = running("uninstall", "worker");
    await vi.waitFor(() => expect(stopped.lines).toHaveLength(2), 10_000);
    await cli("uninstall", "control-plane");
    stopped.stop();
    expect((await stopped.done).exitCode).toBe(130);
    expect(stopped.lines.at(-1)).toMatch(new RegExp(`^worker-studio still takes no runs: No control plane answers at ${base} `));
  }, 20_000);

  it("does not wait for a worker that cannot be asked, unless it is told to go on", async () => {
    const { cli, base, files } = await installed();
    await cli("uninstall", "control-plane");
    const refused = await cli("uninstall", "worker");
    expect(refused.exitCode).toBe(1);
    expect(refused.lines).toEqual(["Letting worker-studio finish what it holds. --now would not wait."]);
    expect(refused.stderr).toMatch(new RegExp(`^factorify-worker\\.service cannot be asked what it holds: No control plane answers at ${base} \\(.+\\)\\. .+ To remove it all the same: --now\\n$`));
    expect(files()).toContain("factorify-worker.service");
    expect((await cli("uninstall", "worker", "--now")).exitCode).toBe(0);
    expect(files()).not.toContain("factorify-worker.service");
  }, 20_000);

  it("leaves a service alone that somebody else wrote", async () => {
    const { cli, at, files } = await setup();
    writeFiles(at(""), { ".config/systemd/user/factorify-worker.service": "[Service]\n" });
    expect(await cli("uninstall", "worker")).toMatchObject({ exitCode: 1, stderr: `factorify install did not write ${at(".config/systemd/user/factorify-worker.service")}, so it is left alone.\n` });
    expect(files()).toEqual(["factorify-worker.service"]);
    expect(await cli("uninstall", "films")).toMatchObject({ exitCode: 2 });
    expect(await cli("uninstall", "control-plane", "--name", "films")).toMatchObject({ exitCode: 2 });
  });
});
