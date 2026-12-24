import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { tempDir } from "@factorify/testing/testing";
import { mustRun, type RunOptions, runProgram, thisMachine } from "./machine";

const run = (program: string, args: ReadonlyArray<string>, options?: RunOptions) => runProgram(program, args, options);

const sh = (script: string, options?: RunOptions) => run("sh", ["-c", script], options);

it.effect("runs a program to its end, in a folder, with settings of its own over those there are", () => Effect.gen(function* () {
  const cwd = tempDir();
  const lines: Array<string> = [];
  const ran = yield* sh('pwd; echo "$GREETING $HOME"; echo no >&2; exit 3', { cwd, env: { GREETING: "hello" }, onLine: (line) => lines.push(line) });
  expect(ran).toEqual({ exitCode: 3, stdout: `${cwd}\nhello ${process.env["HOME"]}`, stderr: "no" });
  expect([...lines].sort()).toEqual([cwd, `hello ${process.env["HOME"]}`, "no"].sort());
}));

it.effect("says so, as a shell does, when there is no such program or it was stopped", () => Effect.gen(function* () {
  expect(yield* run("no-such-program-here", [])).toEqual({ exitCode: 127, stdout: "", stderr: "no-such-program-here: command not found" });
  expect(yield* sh("kill -TERM $$")).toMatchObject({ exitCode: 143 });
  // As Node does when it is out of memory.
  expect(yield* sh("kill -ABRT $$")).toMatchObject({ exitCode: 134 });
}));

it.effect("answers what a program printed, or fails with the end of what it said", () => Effect.gen(function* () {
  const must = (script: string) =>
    mustRun(thisMachine(), "Counting", "sh", ["-c", script]).pipe(Effect.catch((failure) => Effect.succeed(failure)));
  expect(yield* must("echo one; echo two")).toBe("one\ntwo");
  expect(yield* must("echo out; echo why >&2; exit 1")).toMatchObject({ message: "Counting failed:\n  why", exitCode: 1 });
  expect(yield* must("seq 1 40; exit 1")).toMatchObject({ message: `Counting failed:\n${Array.from({ length: 15 }, (_, i) => `  ${26 + i}`).join("\n")}` });
  expect(yield* must("exit 4")).toMatchObject({ message: "Counting failed:\n  it ended with 4 and did not say why" });
}));
