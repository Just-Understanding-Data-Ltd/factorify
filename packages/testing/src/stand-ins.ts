/**
 * launchctl, systemctl and corepack for tests that install and update a whole machine, run as
 * `node stand-ins.ts <folder> <program> <arguments>`. It reads the file of a service and really starts what
 * that says, but knows no service that it was not given. The folder keeps the process and the log of each.
 * pnpm does nothing but write a page, and waits as long as there is a file `hold` in the folder.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const [folder = "", program = "", ...args] = process.argv.slice(2);
const HOME = process.env["HOME"] ?? "";

const print = (text: string): void => void process.stdout.write(`${text}\n`);

const pidFile = (id: string): string => join(folder, `${id}.pid`);
const logFile = (id: string): string => join(folder, `${id}.log`);
const pidOf = (id: string): number => (existsSync(pidFile(id)) ? Number(readFileSync(pidFile(id), "utf8")) : 0);
const isAlive = (pid: number): boolean => {
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** What launchd reads in a file of ours. */
const readPlist = (text: string) => {
  const strings = (xml = "") => [...xml.matchAll(/<string>(.*?)<\/string>/g)].map(([, value = ""]) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  const after = (key: string) => strings(text.split(`<key>${key}</key>`)[1])[0] ?? "";
  return { command: strings(/<array>(.*?)<\/array>/s.exec(text)?.[1]), cwd: after("WorkingDirectory"), path: after("PATH"), log: after("StandardOutPath") };
};

/** What systemd reads in a file of ours, with no spaces in any path. */
const readUnit = (id: string, text: string) => {
  const after = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1] ?? "";
  return { command: after("ExecStart").split(" "), cwd: after("WorkingDirectory"), path: after("Environment").replace("PATH=", ""), log: logFile(id) };
};

const start = (id: string, file: string): void => {
  const text = readFileSync(file, "utf8");
  const { command: [node = "", ...rest], cwd, path, log } = file.endsWith(".plist") ? readPlist(text) : readUnit(id, text);
  const output = openSync(log, "a");
  const child = spawn(node, rest, { cwd, env: { HOME, PATH: path, TMPDIR: process.env["TMPDIR"] }, detached: true, stdio: ["ignore", output, output] });
  child.unref();
  writeFileSync(pidFile(id), String(child.pid));
};

const stop = async (id: string): Promise<void> => {
  const pid = pidOf(id);
  if (isAlive(pid)) process.kill(pid, "SIGTERM");
  while (isAlive(pid)) await pause(20);
};

const remove = async (id: string): Promise<void> => {
  await stop(id);
  rmSync(pidFile(id));
};

const launchctl = async ([verb, ...rest]: ReadonlyArray<string>): Promise<number> => {
  const last = rest.at(-1) ?? "";
  if (verb === "bootstrap") {
    start(basename(last, ".plist"), last);
    return 0;
  }
  const id = basename(last);
  if (!existsSync(pidFile(id))) return 113;
  const file = join(HOME, "Library/LaunchAgents", `${id}.plist`);
  if (verb === "print") print([`${last} = {`, `\tstdout path = ${readPlist(readFileSync(file, "utf8")).log}`, ...(isAlive(pidOf(id)) ? [`\tpid = ${pidOf(id)}`] : []), "}"].join("\n"));
  if (verb === "bootout") await remove(id);
  if (verb === "kickstart") {
    await stop(id);
    start(id, file);
  }
  return 0;
};

const systemctl = async (words: ReadonlyArray<string>): Promise<number> => {
  const [verb, ...rest] = words.filter((word) => word !== "--user");
  const id = rest.at(-1) ?? "";
  const file = join(HOME, ".config/systemd/user", id);
  if (verb === "show") {
    const ids = readdirSync(folder).filter((name) => name.endsWith(".pid")).map((name) => basename(name, ".pid"));
    print(ids.map((one) => `Id=${one}\nMainPID=${isAlive(pidOf(one)) ? pidOf(one) : 0}`).join("\n\n"));
  }
  if (verb === "enable") start(id, file);
  if (verb === "disable") await remove(id);
  if (verb === "restart") {
    await stop(id);
    start(id, file);
  }
  return 0;
};

const corepack = async (words: ReadonlyArray<string>): Promise<number> => {
  while (existsSync(join(folder, "hold"))) await pause(20);
  const out = words[words.indexOf("--outDir") + 1];
  if (words.includes("build") && out !== undefined) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "index.html"), "<title>Workbench</title>");
  }
  return 0;
};

const journalctl = (words: ReadonlyArray<string>): number => {
  print(readFileSync(logFile(words[words.indexOf("--unit") + 1] ?? ""), "utf8"));
  return 0;
};

const programs = { launchctl, systemctl, corepack, journalctl, loginctl: () => 0 };
const run = Object.entries(programs).find(([name]) => name === program)?.[1];
if (run === undefined) process.stderr.write(`${program}: not on this machine\n`);
process.exitCode = run === undefined ? 127 : await run(args);
