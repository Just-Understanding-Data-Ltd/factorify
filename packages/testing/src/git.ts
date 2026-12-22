import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./run";

/** What makes git leave out the settings of whoever runs the tests. */
export const GIT_ALONE = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

/** Runs git in a folder, and answers what it prints. */
export const git = (folder: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...GIT_ALONE },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** The text of files, by their path in a folder. */
export type Files = Readonly<Record<string, string>>;

export const writeFiles = (folder: string, files: Files): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
};

/** A remote repository in a temporary folder, somebody who pushes to it, and checkouts of it. */
export const makeRemote = (files: Files) => {
  const root = tempDir();
  const [remote, author] = [join(root, "origin.git"), join(root, "author")];
  git(root, "init", "--quiet", "--bare", "--initial-branch", "main", remote);
  // After a push git would tidy up in the background, and a clone made meanwhile trips over its lock.
  git(remote, "config", "receive.autogc", "false");
  git(root, "clone", "--quiet", remote, author);
  /** Commits these files and pushes them, and answers the commit. */
  const publish = (message: string, changed: Files): string => {
    writeFiles(author, changed);
    git(author, "add", ".");
    git(author, "commit", "--quiet", "--message", message);
    git(author, "push", "--quiet", "origin", "HEAD:main");
    return git(author, "rev-parse", "HEAD");
  };
  const first = publish("start", files);
  const checkout = (name = "checkout"): string => {
    git(root, "clone", "--quiet", remote, join(root, name));
    return join(root, name);
  };
  return { root, remote, first, publish, checkout };
};
