import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

export const write = (folder: string, files: Readonly<Record<string, string>>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
};

/** Saves a change in a checkout, as its next commit. */
export const commit = (checkout: string, files: Readonly<Record<string, string>>): void => {
  write(checkout, files);
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "work");
};

/** The main checkout of a small repository that ignores what this one does. The caller removes the folder. */
export const repository = (files: Readonly<Record<string, string>>): string => {
  const main = realpathSync(mkdtempSync(join(tmpdir(), "factorify-worktree-")));
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.name", "Test");
  git(main, "config", "user.email", "test@example.test");
  commit(main, { ".gitignore": ".worktrees/\n.factorify/\nverticals/*\n!verticals/example/\n", ...files });
  return main;
};
