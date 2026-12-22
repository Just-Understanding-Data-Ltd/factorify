import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { onTestFinished } from "vitest";

export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** What an effect fails with; one that succeeds fails the test. */
export const failureOf = <A, E>(effect: Effect.Effect<A, E>): Promise<E> => run(Effect.flip(effect));

/** A new folder, removed when the test that asks for it and its `afterEach` hooks are done. */
export const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
