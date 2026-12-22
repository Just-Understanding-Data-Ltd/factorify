/** Which code this is, so that a control plane and its workers can say whether they run the same. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Option, Schema } from "effect";

/** This file is three folders below the checkout, and so is the control plane's bundle. */
const CHECKOUT = resolve(import.meta.dirname, "../../..");

const decodePackage = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ name: Schema.Literal("factorify"), version: Schema.String })),
);

/** Always seven characters: how far git abbreviates by itself differs from one machine to the next. */
const withCommit = (version: string, commit: string): string => `${version}+${commit.slice(0, 7)}`;

/** What `codeVersion` says once the code is at this commit, where package.json holds `packageText`. */
export const versionAt = (commit: string, packageText: string): string =>
  Option.match(decodePackage(packageText), { onNone: () => "unknown", onSome: ({ version }) => withCommit(version, commit) });

/** What `git status` says of a checkout: its commit, and a line for each tracked file that differs from it. */
const gitStatus = (checkout: string): string => {
  // Without a repository of its own, git would answer for the one that the folder happens to be in.
  if (!existsSync(join(checkout, ".git"))) return "";
  try {
    return execFileSync("git", ["--no-optional-locks", "-C", checkout, "status", "--porcelain=v2", "--branch", "--untracked-files=no"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
};

/**
 * The package's version with the commit it was built from, such as `0.1.0+154221e`, or
 * `0.1.0+154221e.changed` when tracked files were changed since. Read it once, at the start:
 * an update changes the checkout while the old code still runs.
 */
export const codeVersion = (checkout: string = CHECKOUT): string => {
  const file = join(checkout, "package.json");
  const found = existsSync(file) ? decodePackage(readFileSync(file, "utf8")) : Option.none();
  if (Option.isNone(found)) return "unknown";
  const { version } = found.value;
  const lines = gitStatus(checkout).split("\n");
  const commit = /^# branch\.oid ([0-9a-f]+)/.exec(lines[0] ?? "")?.[1];
  if (commit === undefined) return version;
  const changed = lines.some((line) => line !== "" && !line.startsWith("#"));
  return `${withCommit(version, commit)}${changed ? ".changed" : ""}`;
};
