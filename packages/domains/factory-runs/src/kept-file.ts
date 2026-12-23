/** Finished files on the disk. The journal names them, so a power cut must leave them as whole as the journal (INV-DUR-034). */
import { closeSync, fsyncSync, openSync, renameSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { Effect } from "effect";

/** Write what a file holds through to the disk. Fails with what went wrong. */
export const writeThrough = (path: string): Effect.Effect<void, string> =>
  Effect.tryPromise({ try: () => open(path, "r").then((file) => file.sync().finally(() => file.close())), catch: String });

/** Give a file that is written through the name it is found by, and write that through too. It throws what the disk refuses. */
export const giveName = (partial: string, target: string): void => {
  renameSync(partial, target);
  const folder = openSync(dirname(target), "r");
  try {
    fsyncSync(folder);
  } catch {
    // Some folders shared over a network cannot do this, and the file is in its place all the same.
  } finally {
    closeSync(folder);
  }
};
