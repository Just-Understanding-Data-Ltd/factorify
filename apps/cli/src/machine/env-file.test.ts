import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { tempDir } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { SETTINGS, writeEnvFile } from "./env-file";
import { attempt } from "./testing";

describe("a service's settings", () => {
  it("are those that docs/SETTINGS.md says the control plane and the worker read", () => {
    const docs = readFileSync(join(import.meta.dirname, "../../../../docs/SETTINGS.md"), "utf8");
    const rows = docs.split("\n").flatMap((line) => {
      const [, names, usedBy] = /^\| (`.+?`) \| (.+?) \|/.exec(line) ?? [];
      return names === undefined || usedBy === undefined ? [] : [{ names: names.replaceAll("`", "").split(", "), usedBy }];
    });
    const usedBy = (who: RegExp) => rows.flatMap((row) => (who.test(row.usedBy) ? row.names : [])).sort();
    expect([...SETTINGS["control-plane"]].sort()).toEqual(usedBy(/control plane|both/));
    expect([...SETTINGS.worker].sort()).toEqual(usedBy(/worker|both/));
  });

  it("read back from their file as they are, and nobody else can read them", async () => {
    const path = join(tempDir(), "deep/worker.env");
    const settings = { PLAIN: "http://127.0.0.1:4310", SPACES: " a b ", HASH: "a#b", EXPANDS: "$HOME ${HOME} \\n", QUOTES: `it's "so"`, TICKS: "`it's`", LINES: "one\ntwo=2" };
    expect(await attempt(writeEnvFile(path, "# Two\n# lines", settings))).toBeUndefined();
    const text = readFileSync(path, "utf8");
    expect(text).toMatch(/^# Two\n# lines\nPLAIN=http:\/\/127\.0\.0\.1:4310\n/);
    expect(parseEnv(text)).toEqual(settings);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("never replace a file that is there, or one that would read back as something else", async () => {
    const path = join(tempDir(), "worker.env");
    expect(await attempt(writeEnvFile(path, "#", { TOKEN: "'\"`" }))).toMatchObject({ message: "TOKEN has every kind of quotes in it, which no such file can hold." });
    await attempt(writeEnvFile(path, "#", { A: "1" }));
    expect(await attempt(writeEnvFile(path, "#", { A: "2" }))).toMatchObject({ exitCode: 1 });
    expect(readFileSync(path, "utf8")).toBe("#\nA=1\n");
  });
});
