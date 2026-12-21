import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../../..");

/** Every tracked file that is still on disk, except this one, which spells the patterns out. */
const trackedFiles = () =>
  execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
    .split(/\r?\n/)
    .filter((file) => file.length > 0)
    .filter((file) => file !== "pnpm-lock.yaml" && !file.endsWith("factories/src/purity.test.ts"))
    .filter((file) => existsSync(join(repoRoot, file)))
    .map((file) => ({ file, text: readFileSync(join(repoRoot, file), "utf8") }));

/** Details of a real person or machine, by shape, so this public test names none of them. */
const PRIVATE_DETAILS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: "personal mailbox", pattern: /[\w.+-]+@(?:gmail|googlemail|outlook|hotmail|icloud)\.com/i },
  { label: "Tailscale address", pattern: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
  { label: "home directory", pattern: /\/(?:Users|home)\/(?!op\b|user\b|runner\b|node\b|test\b)[a-z][\w-]+/ },
];

describe("what the repository may contain", () => {
  it("names no personal mailbox, private network address or home directory in a tracked file", () => {
    const found = trackedFiles().flatMap(({ file, text }) =>
      PRIVATE_DETAILS.filter(({ pattern }) => pattern.test(text)).map(({ label }) => `${file}: ${label}`),
    );
    expect(found).toEqual([]);
  });

  it("holds text only: no images, media, databases or archives", () => {
    const binary = trackedFiles().filter(({ text }) => text.includes("\u0000"));
    expect(binary.map(({ file }) => file)).toEqual([]);
  });

  // Private verticals sit beside the example one, git-ignored; the core must not mention them.
  it("names no private vertical that this checkout has", () => {
    const privateVerticals = readdirSync(join(repoRoot, "verticals"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "example")
      .map((entry) => entry.name);
    const found = trackedFiles().flatMap(({ file, text }) =>
      privateVerticals.filter((name) => text.toLowerCase().includes(name.toLowerCase())).map((name) => `${file}: ${name}`),
    );
    expect(found).toEqual([]);
  });
});
