import { lstatSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { safeCopyIfNotDesktop } from "./files";

const setMtime = (path: string, secondsAgo: number) => {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(path, t, t);
};

describe("safeCopyIfNotDesktop", () => {
  it("copies a file the isolated home does not have yet", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "src.json"), "login-1");
    safeCopyIfNotDesktop(join(dir, "src.json"), join(dir, "dest.json"));
    expect(readFileSync(join(dir, "dest.json"), "utf8")).toBe("login-1");
  });

  // Codex and pi rotate OAuth refresh tokens inside auth.json. Copying the real file over the
  // shared isolated copy on every turn threw away a token the harness had just refreshed.
  it("keeps an isolated copy the harness refreshed after the real file last changed", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "src.json"), "login-1");
    setMtime(join(dir, "src.json"), 120);
    writeFileSync(join(dir, "dest.json"), "refreshed-by-harness");
    setMtime(join(dir, "dest.json"), 10);
    safeCopyIfNotDesktop(join(dir, "src.json"), join(dir, "dest.json"));
    expect(readFileSync(join(dir, "dest.json"), "utf8")).toBe("refreshed-by-harness");
  });

  it("replaces the isolated copy after a fresh login in the real home", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "dest.json"), "old-copy");
    setMtime(join(dir, "dest.json"), 120);
    writeFileSync(join(dir, "src.json"), "login-2");
    setMtime(join(dir, "src.json"), 10);
    safeCopyIfNotDesktop(join(dir, "src.json"), join(dir, "dest.json"));
    expect(readFileSync(join(dir, "dest.json"), "utf8")).toBe("login-2");
  });

  // What an isolated home has of the user's may be a link to it.
  it("puts the file where a link leads, and leaves the link and nothing else", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "real.json"), "login-1");
    setMtime(join(dir, "real.json"), 120);
    symlinkSync(join(dir, "real.json"), join(dir, "dest.json"));
    writeFileSync(join(dir, "src.json"), "login-2", { mode: 0o600 });
    safeCopyIfNotDesktop(join(dir, "src.json"), join(dir, "dest.json"));
    expect(readFileSync(join(dir, "real.json"), "utf8")).toBe("login-2");
    expect(lstatSync(join(dir, "real.json")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(dir, "dest.json")).isSymbolicLink()).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["dest.json", "real.json", "src.json"]);
  });
});
