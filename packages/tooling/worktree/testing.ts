import { type Files, git, tempDir, writeFiles } from "@factorify/testing/testing";

/** Saves a change in a checkout, as its next commit. */
export const commit = (checkout: string, files: Files): void => {
  writeFiles(checkout, files);
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "work");
};

/** The main checkout of a small repository that ignores what this one does. */
export const repository = (files: Files): string => {
  const main = tempDir();
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.name", "Test");
  git(main, "config", "user.email", "test@example.test");
  commit(main, { ".gitignore": ".worktrees/\n.factorify/\nverticals/*\n!verticals/example/\n", ...files });
  return main;
};
