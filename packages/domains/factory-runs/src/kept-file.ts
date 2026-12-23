/** Finished files on the disk. The journal names them, so a power cut must leave them as whole as the journal (INV-DUR-034). */
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect } from "effect";

/** Write what a file holds through to the disk. Fails with what went wrong. */
export const writeThrough = (path: string): Effect.Effect<void, string> =>
  Effect.tryPromise({ try: () => open(path, "r").then((file) => file.sync().finally(() => file.close())), catch: String });

/** Give a file that is written through the name it is found by, and write that through too. It throws when the file cannot have the name. */
export const giveName = (partial: string, target: string): void => {
  renameSync(partial, target);
  try {
    const folder = openSync(dirname(target), "r");
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  } catch {
    // Some folders, such as those shared over a network, cannot do this. The file is in its place all the same.
  }
};

const onDisk = <A>(work: () => A): Effect.Effect<A, string> => Effect.try({ try: work, catch: String });

/**
 * Put a finished file into a folder. `write` fills it under a name that nothing reads and answers with its own `name`,
 * which it gets once it is written through. Of one that fails nothing stays.
 */
export const keepFile = <A extends { readonly name: string }, E>(
  folder: string,
  write: (partial: string) => Effect.Effect<A, E>,
): Effect.Effect<A & { readonly path: string }, E | string> => {
  const partial = join(folder, `.${randomUUID()}.part`);
  return Effect.gen(function* () {
    yield* onDisk(() => mkdirSync(folder, { recursive: true }));
    const file = yield* write(partial);
    const path = join(folder, file.name);
    yield* writeThrough(partial);
    yield* onDisk(() => giveName(partial, path));
    return { ...file, path };
  }).pipe(Effect.ensuring(Effect.ignore(onDisk(() => rmSync(partial, { force: true })))));
};
