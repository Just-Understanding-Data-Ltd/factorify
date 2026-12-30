/**
 * The rules for a folder that config.toml names under [[tidy_folders]]: what such a rule may say, and where on a
 * machine it may point. A worker removes what is in these folders, so a rule that is not plainly safe does
 * nothing. Safe in a browser.
 */
import type { TidyFolder } from "./factorify-config.ts";

/** How far into a folder the things can lie that one rule is about. */
export const TIDY_DEPTH_MAX = 3;

/** A home folder is two deep on most machines, and so is all that the system keeps beside the homes. */
const FEWEST_PARTS = 3;

const partsOf = (path: string): ReadonlyArray<string> => path.split("/").filter((part) => part !== "");

/** The last part of a path: what the folders of a rule are called in the bucket, unless it says. */
export const lastPartOf = (path: string): string => partsOf(path).at(-1) ?? "";

const NAME_IN_BUCKET = /^[\w.-]+(\/[\w.-]+)*$/;

/** Whether a folder can be kept in the bucket under this name: no part of it may lead out of the place of folders there. */
export const isNameInBucket = (name: string): boolean => NAME_IN_BUCKET.test(name) && !name.split("/").some((part) => /^\.+$/.test(part));

/** What is wrong with one setting of a rule, as the rest of a sentence that begins with the name of the setting. */
export interface TidyFault {
  readonly setting: "path" | "older_than_hours" | "as" | "prefix" | "depth";
  readonly what: string;
}

const TOO_NEAR = `Name a folder at least ${FEWEST_PARTS} deep that only holds what may go, such as "/data/renders/old".`;

const pathFault = (path: string): string | undefined => {
  const fromHome = path.startsWith("~/");
  const parts = partsOf(fromHome ? path.slice(1) : path);
  if ((!fromHome && !path.startsWith("/")) || path.includes("\0") || parts.some((part) => part === "." || part === "..")) {
    return `cannot be ${JSON.stringify(path)}: name the folder from the root of the disk, or from the home folder of the worker with "~/", and without "." or ".." in it.`;
  }
  if (fromHome) return parts.length === 0 ? `cannot be ${JSON.stringify(path)}: that is the home folder itself. Name a folder in it that only holds what may go.` : undefined;
  return parts.length < FEWEST_PARTS ? `cannot be ${JSON.stringify(path)}: that is the root of the disk or too near it. ${TOO_NEAR}` : undefined;
};

const prefixFault = (prefix: string): string | undefined => {
  if (prefix.includes("/") || prefix.includes("\0")) return `cannot be ${JSON.stringify(prefix)}: it is the beginning of a name, without "/" in it.`;
  return prefix === "." || prefix === ".." ? `cannot be ${JSON.stringify(prefix)}: a prefix for hidden things says more than the dot, as ".partial-" does.` : undefined;
};

/** What is wrong with a rule on any machine, each as the rest of a sentence. Empty when it can be used. */
export const tidyFolderFaults = ({ path, olderThanHours, how, as, prefix, depth }: TidyFolder): ReadonlyArray<TidyFault> => {
  const faults: Array<TidyFault> = [];
  const add = (setting: TidyFault["setting"], what: string | undefined) => {
    if (what !== undefined) faults.push({ setting, what });
  };
  add("path", pathFault(path));
  add("older_than_hours", Number.isFinite(olderThanHours) && olderThanHours > 0 ? undefined : `must be a number above 0, not ${olderThanHours}.`);
  add(
    "as",
    how === "archive" && !isNameInBucket(as)
      ? `cannot be ${JSON.stringify(as)}: the name of a folder in the bucket is made of letters, digits, ".", "-" and "_", with "/" between its parts.`
      : undefined,
  );
  add("prefix", prefixFault(prefix));
  add("depth", Number.isInteger(depth) && depth >= 1 && depth <= TIDY_DEPTH_MAX ? undefined : `must be a whole number from 1 to ${TIDY_DEPTH_MAX}, not ${depth}.`);
  return faults;
};

/** Whether one folder is another or lies in it. */
const isWithin = (inner: string, outer: string): boolean => {
  const within = partsOf(inner);
  return partsOf(outer).every((part, place) => within[place] === part);
};

/** A machine, as far as a rule has to know it. */
export interface TidyPlace {
  /** The home folder of whoever tidies. */
  readonly home: string;
  /** Folders that are looked after by rules of their own, such as the working folders of runs: a rule may neither lie in one nor hold one. */
  readonly apart: ReadonlyArray<string>;
}

/**
 * Where a path of a rule leads on one machine, and why nothing there may be tidied, each as a sentence that
 * says what to change. A rule is only carried out where this finds no fault.
 */
export const placeTidyFolder = (written: string, { home, apart }: TidyPlace): { readonly path: string; readonly faults: ReadonlyArray<string> } => {
  const path = `/${partsOf(written.startsWith("~/") ? `${home}/${written.slice(2)}` : written).join("/")}`;
  const faults: Array<string> = [];
  if (isWithin(home, path)) faults.push(`"${path}" is the home folder or holds it. Name a folder in it that only holds what may go.`);
  else if (partsOf(path).length < FEWEST_PARTS) faults.push(`"${path}" is the root of the disk or too near it. ${TOO_NEAR}`);
  for (const own of apart) {
    if (isWithin(path, own) || isWithin(own, path)) faults.push(`"${path}" lies in "${own}" or holds it, which is looked after by rules of its own. Leave it out.`);
  }
  return { path, faults };
};

/** An age as people say it. */
export const ageText = (hours: number): string => {
  const [count, unit] = hours % 24 === 0 ? [hours / 24, "day"] : [hours, "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};
