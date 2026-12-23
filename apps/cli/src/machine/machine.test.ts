import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { tempDir } from "@factorify/testing/testing";
import { mustRun, type RunOptions, runProgram, thisMachine } from "./machine";

const run = (program: string, args: ReadonlyArray<string>, options?: RunOptions) =>
  Effect.runPromise(runProgram(program, args, options).pipe(Effect.provide(NodeServices.layer)));

const sh = (script: string, options?: RunOptions) => run("sh", ["-c", script], options);

it("runs a program to its end, in a folder, with settings of its own over those there are", async () => {
  const cwd = tempDir();
  const lines: Array<string> = [];
  const ran = await sh('pwd; echo "$GREETING $HOME"; echo no >&2; exit 3', { cwd, env: { GREETING: "hello" }, onLine: (line) => lines.push(line) });
  expect(ran).toEqual({ exitCode: 3, stdout: `${cwd}\nhello ${process.env["HOME"]}`, stderr: "no" });
  expect([...lines].sort()).toEqual([cwd, `hello ${process.env["HOME"]}`, "no"].sort());
});

it("says so, as a shell does, when there is no such program or it was stopped", async () => {
  expect(await run("no-such-program-here", [])).toEqual({ exitCode: 127, stdout: "", stderr: "no-such-program-here: command not found" });
  expect(await sh("kill -TERM $$")).toMatchObject({ exitCode: 143 });
  // As Node does when it is out of memory.
  expect(await sh("kill -ABRT $$")).toMatchObject({ exitCode: 134 });
});

it("answers what a program printed, or fails with the end of what it said", async () => {
  const must = (script: string) =>
    Effect.runPromise(mustRun(thisMachine(), "Counting", "sh", ["-c", script]).pipe(Effect.catch((failure) => Effect.succeed(failure)), Effect.provide(NodeServices.layer)));
  expect(await must("echo one; echo two")).toBe("one\ntwo");
  expect(await must("echo out; echo why >&2; exit 1")).toMatchObject({ message: "Counting failed:\n  why", exitCode: 1 });
  expect(await must("seq 1 40; exit 1")).toMatchObject({ message: `Counting failed:\n${Array.from({ length: 15 }, (_, i) => `  ${26 + i}`).join("\n")}` });
  expect(await must("exit 4")).toMatchObject({ message: "Counting failed:\n  it ended with 4 and did not say why" });
});
