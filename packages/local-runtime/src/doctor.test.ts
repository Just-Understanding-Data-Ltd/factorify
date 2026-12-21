import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { LocalDoctor, LocalRuntimeLive } from "./index";

const exec = promisify(execFile);

describe("LocalDoctor", () => {
  it("runs read-only diagnostics without mutating worktree state or database.config.json", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-runtime-doctor-"));
    try {
      await exec("git", ["init", "-b", "main", root]);
      await exec("git", ["-C", root, "config", "user.email", "test@example.test"]);
      await exec("git", ["-C", root, "config", "user.name", "Test"]);
      const dbConfig = JSON.stringify({ provider: "postgres", decision: null }) + "\n";
      await writeFile(join(root, "database.config.json"), dbConfig);
      await exec("git", ["-C", root, "add", "."]);
      await exec("git", ["-C", root, "commit", "-m", "init"]);

      const report = await Effect.runPromise(
        Effect.gen(function* () {
          const doctor = yield* LocalDoctor;
          return yield* doctor.runDoctor(root);
        }).pipe(Effect.provide(LocalRuntimeLive)),
      );

      expect(report.ok).toBe(true);
      expect(report.root).toBe(root);
      expect(report.summary.fail).toBe(0);
      expect(report.summary.warn).toBeGreaterThan(0);
      expect(
        report.checks.find((c) => c.id === "database-config")?.status,
      ).toBe("warn");
      expect(report.snapshot.seeded).toBe(false);

      // Verify database.config.json was untouched and state/ was not created
      expect(await readFile(join(root, "database.config.json"), "utf8")).toBe(
        dbConfig,
      );
      await expect(readFile(join(root, "state/worktree.json"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
