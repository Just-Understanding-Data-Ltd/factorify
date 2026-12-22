import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { onTestFinished } from "vitest";

export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** What an effect fails with; one that succeeds fails the test. */
export const failureOf = <A, E>(effect: Effect.Effect<A, E>): Promise<E> => run(Effect.flip(effect));

/** The value, or a test failure that says what was missing. */
export const must = <A>(value: A | null | undefined, what: string): A => {
  if (value === null || value === undefined) throw new Error(`Expected ${what}`);
  return value;
};

/** The value of a JSON column or body, to compare with. */
export const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

/** A new folder by its real path, removed when the test that asks for it and its `afterEach` hooks are done. */
export const tempDir = (): string => {
  // The temporary folder of a Mac is a link.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factorify-test-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
