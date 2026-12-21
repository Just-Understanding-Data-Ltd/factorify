// Runs a supervised child under runSupervisedMain until a signal arrives; see process.test.ts.
import { Effect, FileSystem } from "effect";
import { LocalRuntimeLive, ProcessSupervisor, runSupervisedMain } from "../index.ts";

const [pidFile] = process.argv.slice(2);
if (pidFile === undefined) throw new Error("usage: hangup-main.ts <pid-file>");

runSupervisedMain(
  LocalRuntimeLive,
  Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* ProcessSupervisor;
      const child = yield* proc.spawnSupervised(
        "sleeper",
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore", shutdownTimeoutMs: 500 },
      );
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(pidFile, String(child.pid));
      return yield* Effect.never;
    }),
  ),
);
