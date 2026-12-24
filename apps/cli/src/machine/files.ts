/** Files of this machine, as the commands use them: what does not work is a refusal that says why. */
import { dirname } from "node:path";
import { Effect, FileSystem } from "effect";
import { refuse } from "../commands/command";

const inWords = Effect.mapError(({ message }: { readonly message: string }) => refuse(message));

export const isThere = (path: string) => FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(path)), Effect.orElseSucceed(() => false));

/** What a file holds: nothing when it cannot be read. */
export const readText = (path: string) => FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.readFileString(path)), Effect.orElseSucceed(() => ""));

export const makeFolder = (path: string) => FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.makeDirectory(path, { recursive: true })), inWords);

/** Writes a file, and its folder first. */
export const writeFile = Effect.fnUntraced(function* (path: string, text: string, options?: { readonly flag: "wx"; readonly mode: number }) {
  const fs = yield* FileSystem.FileSystem;
  yield* makeFolder(dirname(path));
  yield* inWords(fs.writeFileString(path, text, options));
});

export const removeFile = (path: string) => FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.remove(path, { force: true })), inWords);
