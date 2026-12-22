/** What a fake program leaves behind for a test to read. Run by Node itself, so it imports nothing but Node. */
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

export interface RecordFiles {
  /** Everything the program was given: its arguments, its environment and its input. */
  readonly seen: string;
  /** The programs that must be gone once the turn is over. */
  readonly pids: string;
}

/** The plan a test wrote for this fake. Its path is the first argument. */
export const readPlan = <Plan extends RecordFiles>(): { readonly plan: Plan; readonly args: ReadonlyArray<string> } => {
  const [path = "", ...args] = process.argv.slice(2);
  const plan: Plan = JSON.parse(readFileSync(path, "utf8"));
  appendFileSync(plan.pids, `${process.pid}\n`);
  appendFileSync(plan.seen, `${JSON.stringify({ args, env: process.env })}\n`);
  return { plan, args };
};

/** Start a program of its own that ignores being asked to stop, as a tool an agent started might. */
export const startStubbornHelper = ({ pids }: RecordFiles): void => {
  const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
  appendFileSync(pids, `${helper.pid}\n`);
};
