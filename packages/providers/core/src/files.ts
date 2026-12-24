import { randomUUID } from "node:crypto";
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { Effect, Option, Schema } from "effect";
import type { ProviderHost, SignInStatus } from "./contract";

/** Whether a path is a link into ~/Desktop. macOS asks the user before a program may read there, and nobody is there to answer. */
export const leadsToDesktop = (path: string): boolean => lstatSync(path).isSymbolicLink() && readlinkSync(path).includes("/Desktop/");

/**
 * Copy an optional settings file from one home to another, skipping links into ~/Desktop.
 * The copy happens only when the other file is missing or older than the source: agents
 * refresh OAuth tokens inside such files, and overwriting a refreshed one on every turn
 * would bring back a refresh token that has already been used.
 */
export const safeCopyIfNotDesktop = (src: string, dest: string): void => {
  try {
    if (!existsSync(src)) return;
    if (leadsToDesktop(src)) return;
    if (existsSync(dest) && statSync(dest).mtimeMs >= statSync(src).mtimeMs) return;
    // An agent may be reading the old one, so the new one takes its place at once, also where a link leads.
    const place = existsSync(dest) ? realpathSync(dest) : dest;
    const draft = `${place}.${randomUUID()}`;
    copyFileSync(src, draft);
    renameSync(draft, place);
  } catch {
    // Ignore optional config files
  }
};

/** Write a file that turns running at the same time share, so that none reads half of it. */
export const writeKept = (path: string, text: string, mode?: number): void => {
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  const draft = `${path}.${randomUUID()}`;
  writeFileSync(draft, text, { mode });
  renameSync(draft, path);
};

/** Whether a program is there to be started, by its path or by its name in one of PATH's folders. */
export const isInstalled = (bin: string, env: Readonly<Record<string, string | undefined>>): boolean =>
  (bin.includes("/") ? [bin] : (env["PATH"] ?? "").split(delimiter).flatMap((folder) => (folder ? [join(folder, bin)] : []))).some((path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });

/** Make an isolated home's folders, with ~/Library linked in so the macOS Keychain stays reachable. */
export const makeIsolatedHome = (realHome: string, isolatedHome: string, folders: ReadonlyArray<string>): void => {
  for (const folder of ["", ".config", ...folders]) mkdirSync(join(isolatedHome, folder), { recursive: true });
  const library = join(isolatedHome, "Library");
  if (existsSync(library) || !existsSync(join(realHome, "Library"))) return;
  try {
    symlinkSync(join(realHome, "Library"), library);
  } catch {
    // Another turn linked it first
  }
};

const decodeAuthFile = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

/** What an `auth.json` holds; undefined when it is not a JSON object. */
export const readAuthFile = (text: string): Schema.JsonObject | undefined => Option.getOrUndefined(decodeAuthFile(text));

/** An empty folder in which to ask a program for its models: there is no project for it to read. */
export const modelsFolder = ({ isolatedHome }: ProviderHost): string => {
  const folder = join(isolatedHome, "models");
  mkdirSync(folder, { recursive: true });
  return folder;
};

/** Read a sign-in status from the CLI's own file; "unknown" when the file cannot be read. */
export const statusFromFile = (file: string, read: (text: string) => SignInStatus): Effect.Effect<SignInStatus> =>
  Effect.try({
    try: (): SignInStatus =>
      existsSync(file) ? read(readFileSync(file, "utf8")) : { oauthStatus: "unauthenticated", oauthAccount: null },
    catch: () => "unreadable" as const,
  }).pipe(Effect.orElseSucceed((): SignInStatus => ({ oauthStatus: "unknown", oauthAccount: null })));
