/**
 * Runs before every test file: a machine on which no agent is installed or signed in.
 * A worker looks for agents on PATH and copies their sign-ins out of HOME, so a test that starts
 * one would otherwise start the developer's own agents with the developer's own accounts.
 */
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll } from "vitest";

/** The programs tests may start besides the system's own; agents often live in the same folders. */
const ALLOWED = ["node", "git", "ffmpeg", "ffprobe"];

const isProgram = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// Its name says whose it is, so that what a killed test run started can be found and stopped: see packages/tooling/worktree/servers.ts.
const machine = mkdtempSync(join(tmpdir(), `factorify-tests-${process.pid}-`));
const [bin, home, temporary] = [join(machine, "bin"), join(machine, "home"), join(machine, "tmp")];
for (const folder of [bin, home, temporary]) mkdirSync(folder);

const folders = [dirname(process.execPath), ...(process.env["PATH"] ?? "").split(delimiter).filter(Boolean)];
for (const name of ALLOWED) {
  const found = folders.map((folder) => join(folder, name)).find(isProgram);
  if (found) symlinkSync(found, join(bin, name));
}

// A worker with a run keeps its machine awake, and a test must not do that to the developer's. These do nothing instead.
for (const name of ["caffeinate", "systemd-inhibit"]) symlinkSync("/usr/bin/true", join(bin, name));

process.env["PATH"] = [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter);
process.env["HOME"] = home;
// A real worker keeps its agents' home in the temporary folder, and tests must not write there.
process.env["TMPDIR"] = temporary;
// Would lead to the developer's own T3 Code, which runs all the time and has no program to be found by.
delete process.env["T3CODE_HOME"];
// Would lead to the folder where the developer's own workers share this machine's GPU.
for (const name of ["XDG_STATE_HOME", "FACTORIFY_MACHINE_DIR", "FACTORIFY_HOLDS_GPU"]) delete process.env[name];

afterAll(() => {
  rmSync(machine, { recursive: true, force: true, maxRetries: 3 });
});
