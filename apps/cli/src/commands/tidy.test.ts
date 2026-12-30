/** `factorify tidy` on a machine whose config.toml names folders, with a real disk under its home folder. */
import { existsSync, lutimesSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "@factorify/testing/testing";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeMachine } from "../machine/testing";
import { cliOn } from "./testing";

const Answer = Schema.fromJsonString(
  Schema.Struct({
    dryRun: Schema.Boolean,
    removed: Schema.Array(Schema.Struct({ path: Schema.String, bytes: Schema.Number, reason: Schema.String })),
    retained: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
    warnings: Schema.Array(Schema.String),
  }),
);

/** A machine whose config.toml holds these lines, and whose `~/data` holds these files, all last written to 40 days ago. */
const machineWith = (config: ReadonlyArray<string> | undefined, ...files: ReadonlyArray<string>) => {
  const { machine } = makeMachine({ checkout: tempDir() });
  const data = join(machine.home, "data");
  mkdirSync(data);
  const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
  for (const file of files) {
    mkdirSync(dirname(join(data, file)), { recursive: true });
    writeFileSync(join(data, file), file);
  }
  for (const each of readdirSync(data, { recursive: true, encoding: "utf8" }).reverse()) lutimesSync(join(data, each), old, old);
  const path = join(machine.home, ".config/factorify/config.toml");
  if (config !== undefined) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, config.join("\n"));
  }
  return { data, path, ...cliOn(machine, {}, "tidy") };
};

const DOWNLOADS = ["[[tidy_folders]]", 'path = "~/data/downloads"', "older_than_days = 7"];

describe("factorify tidy", () => {
  // @spec INV-WF-192
  it("says with --dry-run what would go and what stays, and changes nothing", async () => {
    const { data, cli } = machineWith(DOWNLOADS, "downloads/old/a.mp4", "downloads/kept/KEEP", "downloads/.partial-1/a", "downloads/loose.zip");
    const { exitCode, stdout } = await cli("--dry-run");
    expect(exitCode).toBe(0);
    expect(stdout).toBe(
      [
        "Would remove 2 things, 38 bytes:",
        `  ${join(data, "downloads/loose.zip")}  19 bytes  nothing wrote to it for 7 days`,
        `  ${join(data, "downloads/old")}  19 bytes  nothing wrote to it for 7 days`,
        "",
        "Stays (2):",
        `  1  hidden: only a rule whose prefix begins with a dot is about such things: ${join(data, "downloads/.partial-1")}`,
        `  1  marked with a KEEP file: ${join(data, "downloads/kept")}`,
        "",
        "Nothing was changed. Without --dry-run these go, and a worker removes them by itself.",
        "",
      ].join("\n"),
    );
    expect(readdirSync(join(data, "downloads")).sort()).toEqual([".partial-1", "kept", "loose.zip", "old"]);
  });

  it("removes without --dry-run what the dry run named, and nothing else", async () => {
    const { data, cli } = machineWith(DOWNLOADS, "downloads/old/a.mp4", "downloads/kept/KEEP", "downloads/.partial-1/a", "downloads/loose.zip");
    const { exitCode, stdout } = await cli();
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Removed 2 things, 38 bytes:");
    expect(stdout).not.toContain("Nothing was changed");
    expect(readdirSync(join(data, "downloads")).sort()).toEqual([".partial-1", "kept"]);
    expect((await cli()).stdout).toContain("Nothing went.");
  });

  // @spec INV-WF-192
  it("gives the same as JSON for a script", async () => {
    const { data, cli } = machineWith(DOWNLOADS, "downloads/old/a.mp4", "downloads/kept/KEEP");
    const { removed, retained, dryRun, warnings } = Schema.decodeSync(Answer)((await cli("--dry-run", "--json")).stdout);
    expect([dryRun, warnings]).toEqual([true, []]);
    expect(removed).toEqual([{ path: join(data, "downloads/old"), bytes: 19, reason: "nothing wrote to it for 7 days" }]);
    expect(retained).toEqual([{ path: join(data, "downloads/kept"), reason: "marked with a KEEP file" }]);
    expect(existsSync(join(data, "downloads/old/a.mp4"))).toBe(true);
  });

  it("names the lines of config.toml that do nothing, and the folders that are not safe on this machine", async () => {
    const { data, path, cli } = machineWith(
      ["[[tidy_folders]]", 'path = "~/data/renders"', "older_than_days = 0", "", "[[tidy_folders]]", 'path = "~/.config/factorify"', "older_than_days = 1", "", "[[tidy_folders]]", 'path = "~/data/renders"', "older_than_days = 30", 'how = "archive"'],
      "renders/october/film.mp4",
    );
    const { exitCode, stdout } = await cli("--dry-run");
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`${path} line 3: tidy_folders.older_than_days must be a number above 0, not 0. This [[tidy_folders]] does nothing.`);
    expect(stdout).toContain('[[tidy_folders]] "~/.config/factorify" is not tidied:');
    // No bucket is set in this shell, so the folder would stay.
    expect(stdout).toContain("This machine has no bucket");
    expect(stdout).toContain(`  1  no bucket on this machine to keep it in: ${join(data, "renders/october")}`);
    expect(stdout).toContain("Nothing would go.");
  });

  it("says so when config.toml names no folder, or is not there", async () => {
    const none = machineWith(["[storage]", "worker_min_free_gb = 5"]);
    expect(await none.cli("--dry-run")).toMatchObject({ exitCode: 0, stdout: `${none.path} names no [[tidy_folders]], so there is nothing to tidy.\n` });
    const missing = machineWith(undefined);
    const { exitCode, stderr } = await missing.cli();
    expect([exitCode, stderr]).toEqual([1, `No config.toml at ${missing.path}. Run this where the settings of the control plane are, or name the file with FACTORIFY_CONFIG_PATH.\n`]);
    const broken = await machineWith(["[[tidy_folders"]).cli();
    expect(broken.exitCode).toBe(1);
    expect(broken.stderr).toContain("cannot be read: config.toml line 1: unrecognised table header");
  });

  it("is refused with an argument it does not take, and says how it is used", async () => {
    const { cli } = machineWith(DOWNLOADS);
    const refused = await cli("--force");
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("Usage: factorify tidy [--dry-run] [--json]");
    expect((await cli("--help")).stdout).toContain("--dry-run   Say what would go and what stays");
  });
});
