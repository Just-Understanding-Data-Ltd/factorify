import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, tempDir, writeFiles } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { codeVersion, versionAt } from "./version";

/** A folder with Factorify's package.json in it, and a git repository when asked for. */
const checkout = ({ name = "factorify", repository = true }: { readonly name?: string; readonly repository?: boolean } = {}): string => {
  const folder = tempDir();
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version: "1.4.0" }));
  if (repository) {
    git(folder, "init", "--quiet");
    git(folder, "add", ".");
    git(folder, "commit", "--quiet", "--message", "start");
  }
  return folder;
};

describe("the version of the code", () => {
  it("is the package's version and seven characters of the commit, whatever git abbreviates to here", () => {
    const folder = checkout();
    git(folder, "config", "core.abbrev", "12");
    expect(codeVersion(folder)).toBe(`1.4.0+${git(folder, "rev-parse", "HEAD").slice(0, 7)}`);
  });

  it("says when tracked files were changed, and does not mind files that git does not track", () => {
    const folder = checkout();
    const clean = codeVersion(folder);
    writeFileSync(join(folder, "notes.txt"), "mine");
    expect(codeVersion(folder)).toBe(clean);
    writeFileSync(join(folder, "package.json"), `${JSON.stringify({ name: "factorify", version: "1.4.0" })}\n`);
    expect(codeVersion(folder)).toBe(`${clean}.changed`);
    git(folder, "add", ".");
    expect(codeVersion(folder)).toBe(`${clean}.changed`);
  });

  it("can be told of a commit that is not checked out", () => {
    const folder = checkout();
    const commit = git(folder, "rev-parse", "HEAD");
    expect(versionAt(commit, git(folder, "show", `${commit}:package.json`))).toBe(codeVersion(folder));
    expect(versionAt(commit, "{}")).toBe("unknown");
  });

  it("is the package's version alone where there is no commit to name", () => {
    expect(codeVersion(checkout({ repository: false }))).toBe("1.4.0");
    const empty = checkout();
    rmSync(join(empty, ".git"), { recursive: true });
    git(empty, "init", "--quiet");
    expect(codeVersion(empty)).toBe("1.4.0");
  });

  it("does not give the commit of a repository that it only sits in", () => {
    const outer = checkout({ name: "somebody-elses-project" });
    const inner = join(outer, "node_modules", "factorify");
    writeFiles(inner, { "package.json": JSON.stringify({ name: "factorify", version: "1.4.0" }) });
    expect(codeVersion(inner)).toBe("1.4.0");
  });

  it("is unknown for code that is not in a Factorify checkout", () => {
    expect(codeVersion(checkout({ name: "somebody-elses-project" }))).toBe("unknown");
    expect(codeVersion(tempDir())).toBe("unknown");
  });

  it("finds the checkout this code is in", () => {
    expect(codeVersion()).toMatch(/^\d+\.\d+\.\d+(\+[0-9a-f]{7}(\.changed)?)?$/);
  });
});
