import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NodeServices } from "@effect/platform-node";
import { writeFiles } from "@factorify/testing/testing";
import type { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { CommandFailure } from "../commands/command";
import { type InstalledService, serviceFile } from "./service-files";
import { findServices, serviceManager } from "./services";
import { attempt, makeMachine, said, type StandInProgram } from "./testing";

const setup = (platform: string, programs: Readonly<Record<string, StandInProgram>>) => {
  const { machine, ran } = makeMachine({ checkout: "/opt/factorify", platform }, programs);
  const manager = serviceManager(machine);
  if (manager === undefined) throw new Error("There is no service manager here");
  return { machine, manager, ran, home: machine.home };
};

const why = async <A>(effect: Effect.Effect<A, CommandFailure, NodeServices.NodeServices>): Promise<string | undefined> => {
  const answer = await attempt(effect);
  return answer instanceof CommandFailure ? answer.message : undefined;
};

const spec = (home: string): InstalledService => ({
  role: "worker",
  checkout: "/opt/factorify",
  envFile: join(home, "R&D <50%>--worker.env"),
  node: "/usr/bin/node",
  path: "/usr/local/bin:/usr/bin",
  log: join(home, "worker.log"),
});

const PRINTED = ["gui/501/com.factorify.films = {", "\tactive count = 1", "\tstate = running", "", "\tstdout path = LOG", "\tstderr path = LOG", "\truns = 1", "\tpid = 4242", "}"].join("\n");

describe("launchd", () => {
  const PLIST = "Library/LaunchAgents/com.factorify";

  it("finds the agents by their files, with the process of each that runs", async () => {
    const { machine, manager, home, ran } = setup("darwin", {
      launchctl: (args) => (args[1]?.endsWith(".films") ? said(PRINTED) : args[1]?.endsWith(".stopped") ? said(PRINTED.replace("\tpid = 4242\n", "")) : said("", 113, "Could not find service")),
      ps: () => said("4242 1 node /opt/factorify/apps/control-plane/src/index.ts"),
      lsof: () => said("p4242\nfcwd\nn/"),
    });
    expect(await attempt(findServices(machine))).toEqual([]);
    writeFiles(home, { [`${PLIST}.films.plist`]: "", [`${PLIST}.stopped.plist`]: "", [`${PLIST}.not-loaded.plist`]: "", "Library/LaunchAgents/com.example.plist": "", [`${PLIST}.films.plist.bak`]: "" });
    expect(await attempt(manager.list)).toEqual([{ id: "com.factorify.films", pid: 4242 }, { id: "com.factorify.not-loaded", pid: undefined }, { id: "com.factorify.stopped", pid: undefined }]);
    expect(ran).toContain("launchctl print gui/501/com.factorify.films");
    expect(await attempt(findServices(machine))).toMatchObject([
      { id: "com.factorify.films", code: { role: "control-plane", folder: "/opt/factorify" } },
      { id: "com.factorify.not-loaded", code: undefined },
      { id: "com.factorify.stopped", code: undefined },
    ]);
  });

  it("restarts, adds and removes one, and reads the end of its log", async () => {
    let looks = 0;
    const { manager, home, ran } = setup("darwin", {
      launchctl: ([verb]) => {
        if (verb === "print") return looks++ < 4 ? said(PRINTED.replaceAll("LOG", join(home, "films.log"))) : said("", 113);
        // It has only begun to stop.
        return verb === "bootout" ? said("", 36, "Boot-out failed: 36: Operation now in progress") : said();
      },
    });
    const file = join(home, `${PLIST}.films.plist`);
    writeFiles(home, { "films.log": `${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")}\n` });
    expect(await attempt(manager.lastLines("com.factorify.films"))).toBe(Array.from({ length: 15 }, (_, i) => `  line ${15 + i}`).join("\n"));
    ran.length = 0;
    await attempt(manager.restart("com.factorify.films"));
    await attempt(manager.add("com.factorify.films", "<plist/>"));
    expect(readFileSync(file, "utf8")).toBe("<plist/>");
    await attempt(manager.remove("com.factorify.films"));
    expect(existsSync(file)).toBe(false);
    const look = "launchctl print gui/501/com.factorify.films";
    expect(ran).toEqual([
      manager.restartCommand("com.factorify.films"),
      `launchctl bootstrap gui/501 ${file}`,
      look,
      "launchctl bootout gui/501/com.factorify.films",
      ...Array.from({ length: 3 }, () => look),
    ]);
    // One that launchd does not have is only a file.
    writeFiles(home, { [`${PLIST}.films.plist`]: "" });
    await attempt(manager.remove("com.factorify.films"));
    expect([existsSync(file), ran.at(-1)]).toEqual([false, look]);
  });

  it("says what launchd said when it refuses", async () => {
    const { manager } = setup("darwin", { launchctl: () => said("", 5, "Bootstrap failed: 5: Input/output error") });
    expect(await why(manager.restart("com.factorify.films"))).toBe("Restarting com.factorify.films failed:\n  Bootstrap failed: 5: Input/output error");
    expect(await why(manager.add("com.factorify.films", ""))).toBe("Starting com.factorify.films failed:\n  Bootstrap failed: 5: Input/output error");
  });
});

describe("systemd", () => {
  it("finds the units by their name, with the process of each that runs", async () => {
    const { manager, ran } = setup("linux", { systemctl: () => said("MainPID=77\nId=factorify.service\n\nMainPID=0\nId=factorify-worker.service") });
    expect(await attempt(manager.list)).toEqual([{ id: "factorify-worker.service", pid: undefined }, { id: "factorify.service", pid: 77 }]);
    expect(ran).toEqual(["systemctl --user show --property=Id,MainPID factorify*.service"]);
  });

  it("has none where there is no systemd, but does not take silence for none", async () => {
    expect(await attempt(setup("linux", {}).manager.list)).toEqual([]);
    const silent = setup("linux", { systemctl: () => said("", 1, "Failed to connect to bus: No medium found") });
    expect(await why(silent.manager.list)).toBe("Asking systemd for its services failed:\n  Failed to connect to bus: No medium found");
  });

  it("restarts, adds and removes one, and reads the end of its journal", async () => {
    const { manager, ran } = setup("linux", { systemctl: () => said(), journalctl: () => said("one\ntwo") });
    await attempt(manager.restart("factorify.service"));
    await attempt(manager.add("factorify.service", "[Unit]\n"));
    expect(readFileSync(manager.fileOf("factorify.service"), "utf8")).toBe("[Unit]\n");
    await attempt(manager.remove("factorify.service"));
    expect(existsSync(manager.fileOf("factorify.service"))).toBe(false);
    expect(await attempt(manager.lastLines("factorify.service"))).toBe("  one\n  two");
    expect(ran).toEqual([
      manager.restartCommand("factorify.service"),
      "systemctl --user daemon-reload",
      "systemctl --user enable --now factorify.service",
      "systemctl --user disable --now factorify.service",
      "systemctl --user daemon-reload",
      "journalctl --user --unit factorify.service --lines 15 --no-pager --output cat",
    ]);
  });
});

describe("a service that Factorify installed", () => {
  it.each(["darwin", "linux"])("is known again by its file on %s, also while it does not run", async (platform) => {
    const { machine, manager, home } = setup(platform, { systemctl: () => said(`Id=factorify-worker-films.service\nMainPID=0`) });
    const id = manager.idOf("worker", "films");
    expect(id).toBe(platform === "darwin" ? "com.factorify.worker-films" : "factorify-worker-films.service");
    const service = spec(home);
    writeFiles("/", { [service.envFile]: "FACTORIFY_WORKER_NAME=films\n", [manager.fileOf(id)]: serviceFile(platform, id, service) });
    expect(existsSync(manager.fileOf(id))).toBe(true);
    expect(await attempt(findServices(machine))).toEqual([{ id, pid: undefined, code: { role: "worker", folder: "/opt/factorify", settings: { FACTORIFY_WORKER_NAME: "films" } }, isOurs: true }]);
  });

  it("runs from its checkout, with its settings in a file and the PATH that its tools were found on", () => {
    const { envFile, ...service } = spec("/home/user");
    const plist = serviceFile("darwin", "com.factorify.worker", { ...service, envFile });
    expect(plist).toContain("<string>--env-file=/home/user/R&amp;D &lt;50%&gt;--worker.env</string>");
    expect(plist).toContain("<string>apps/cli/src/factorify-cli.ts</string>\n    <string>worker</string>\n    <string>start</string>");
    expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/opt/factorify</string>");
    // An XML comment ends at the first "--".
    expect(/<!--(.*?)-->/s.exec(plist)?.[1]).not.toContain("--");

    const unit = serviceFile("linux", "factorify-worker.service", { ...service, envFile });
    expect(unit).toContain('ExecStart=/usr/bin/node "--env-file=/home/user/R&D <50%%>--worker.env" --import tsx apps/cli/src/factorify-cli.ts worker start\n');
    expect(unit).toContain("Environment=PATH=/usr/local/bin:/usr/bin\n");
  });
});
