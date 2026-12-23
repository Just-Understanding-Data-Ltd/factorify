import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Files, git, writeFiles } from "@factorify/testing/testing";

/** Saves a change in a checkout, as its next commit. */
export const commit = (checkout: string, files: Files): void => {
  writeFiles(checkout, files);
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "work");
};

/** The main checkout of a small repository that ignores what this one does. The caller removes the folder. */
export const repository = (files: Files): string => {
  const main = realpathSync(mkdtempSync(join(tmpdir(), "factorify-worktree-")));
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.name", "Test");
  git(main, "config", "user.email", "test@example.test");
  commit(main, { ".gitignore": ".worktrees/\n.factorify/\nverticals/*\n!verticals/example/\n", ...files });
  return main;
};
