import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { safeCopyIfNotDesktop } from "./harness-files";

const dirs: Array<string> = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-harness-files-"));
  dirs.push(dir);
  return dir;
};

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
});
