/** What a fake program leaves behind for a test to read. Run by Node itself, once for every turn of a test, so it loads little. */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The files of a fake, in the folder that is its first argument. */
export type FakeFile =
  /** Everything the program was given: its arguments, its environment and its input. */
  | "seen"
  /** The programs that must be gone once the turn is over. */
  | "pids"
  /** The server of its turn's tools, as the program found it. */
  | "server"
  // What a test wrote for fake-cli.ts.
  | "lines"
  | "stderr"
  | "exitCode"
  /** There when it prints its lines and then never ends. */
  | "hangs"
  /** What a test wrote for a fake that speaks a protocol. */
  | "plan"
  // What a test wrote for fake-claude.ts, which also takes the lines of fake-cli.ts.
  /** Its answer to the first thing it is asked: what it has. Without one it never answers. */
  | "introduction"
  /** Its answer when it is asked what is left of its limits. Without one it does not know the question. */
  | "usage"
  /** Lines of sh that answer a prompt, instead of recorded lines. */
  | "script"
  /** The tool that the agent calls, with its input. */
  | "tool";

export const [, , folder = "", ...args] = process.argv;

export const note = (file: "seen" | "pids" | "server", text: string): void => appendFileSync(join(folder, file), text);

/** What a test wrote for this fake; undefined when it wrote no such file. */
export const written = (file: FakeFile): string | undefined => {
  const path = join(folder, file);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
};

/** Note that the program was started, and with what. */
export const noteStart = (): void => {
  note("pids", `${process.pid}\n`);
  note("seen", `${JSON.stringify({ args, env: process.env })}\n`);
};

/** Start a program of its own that ignores being asked to stop, as a tool an agent started might. */
export const startStubbornHelper = (): void => {
  const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
  note("pids", `${helper.pid}\n`);
};
