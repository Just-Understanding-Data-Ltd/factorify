/** A machine for tests. Its git is the real one. Any other program is a stand-in that the test gives it, or it is not there. */
import { NodeFileSystem } from "@effect/platform-node";
import { type Files, GIT_ALONE, makeRemote, tempDir, writeFiles } from "@factorify/testing/testing";
import { Effect, type FileSystem } from "effect";
import { type Machine, type Ran, runProgram, type RunOptions } from "./machine";

/** A remote with a repository that passes for Factorify's. */
export const factorifyRemote = (files: Files = {}) =>
  makeRemote({
    "package.json": JSON.stringify({ name: "factorify", version: "1.4.0" }),
    ".gitignore": "node_modules\n.factorify/\ndist/\nverticals/*\n!verticals/example/\n",
    "apps/workbench/package.json": "{}",
    "verticals/example/README.md": "",
    ...files,
  });

export type StandInProgram = (args: ReadonlyArray<string>, options: RunOptions) => Ran | ReturnType<Machine["run"]>;

/** What a stand-in for a program says. */
export const said = (stdout = "", exitCode = 0, stderr = ""): Ran => ({ exitCode, stdout, stderr });

/** A pnpm (corepack) that installs nothing, and builds this page where it is told to. The page is told where the review pages are. */
export const pagePnpm = (page: (verticals: string | undefined) => string = () => "page"): StandInProgram => (args, { env }) => {
  const out = args[args.indexOf("--outDir") + 1];
  if (args.includes("build") && out !== undefined) writeFiles(out, { "index.html": page(env?.["FACTORIFY_VERTICALS_DIR"]) });
  return said();
};

export const makeMachine = (about: Partial<Machine> & Pick<Machine, "checkout">, programs: Readonly<Record<string, StandInProgram>> = {}) => {
  /** What was run, as it would be typed. */
  const ran: Array<string> = [];
  const machine: Machine = {
    home: tempDir(),
    host: "studio.local",
    platform: "linux",
    uid: 501,
    pace: "20 millis",
    patience: "10 seconds",
    run: (program, args, options = {}) =>
      Effect.suspend(() => {
        ran.push([program, ...args].join(" "));
        if (program === "git") return runProgram(program, args, { ...options, env: { ...options.env, ...GIT_ALONE } });
        const answer = programs[program]?.(args, options) ?? said("", 127, `${program}: command not found`);
        return Effect.isEffect(answer) ? answer : Effect.succeed(answer);
      }),
    ...about,
  };
  return { machine, ran };
};

/** Runs a part of a command as a command is run. */
export const carryOut = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> => Effect.runPromise(Effect.provide(effect, NodeFileSystem.layer));

/** The same, and answers what it answers or why it does not. */
export const attempt = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A | E> => carryOut(Effect.catch(effect, (failure) => Effect.succeed(failure)));
