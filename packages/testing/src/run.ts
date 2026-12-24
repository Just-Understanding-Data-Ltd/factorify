import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { it, onTestFinished, vi } from "vitest";

export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** A test that is an effect. */
export const test = <A, E>(name: string, body: () => Effect.Effect<A, E>): void => it(name, () => run(body()));

/** What an effect fails with; one that succeeds fails the test. */
export const failureOf = <A, E>(effect: Effect.Effect<A, E>): Promise<E> => run(Effect.flip(effect));

/** The value, or a test failure that says what was missing. */
export const must = <A>(value: A | null | undefined, what: string): A => {
  if (value === null || value === undefined) throw new Error(`Expected ${what}`);
  return value;
};

/** The value of a JSON column or body, to compare with. */
export const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

/** What waits to end the process group with this number once whoever started it is gone. */
export const guardsOf = (group: number): ReadonlyArray<string> => spawnSync("pgrep", ["-f", ` sh ${group} [0-9]+$`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);

/** A new folder by its real path, removed when the test that asks for it and its `afterEach` hooks are done. */
export const tempDir = (): string => {
  // The temporary folder of a Mac is a link.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factorify-test-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Has a server listen on this machine, and answers with its port. */
const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const address = server.address();
  return must(typeof address === "object" ? address?.port : undefined, "a port");
};

/** A server on this machine that answers like this until the test that asks for it is done, and where it can be reached. */
export const serve = async (listener: RequestListener): Promise<string> => {
  const server = createServer(listener);
  // Else it hangs up after 5 idle seconds, which a busy machine takes between two requests of a test.
  server.keepAliveTimeout = 0;
  const port = await listen(server);
  onTestFinished(
    () =>
      new Promise<void>((closed) => {
        server.close(() => closed());
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${port}`;
};

/** A port that nothing listens on. */
export const freePort = async (): Promise<number> => {
  const server = createServer();
  const port = await listen(server);
  await new Promise((closed) => server.close(closed));
  return port;
};

/** From here on `answer` is asked first about every fetch. One that it has no answer for goes where it went before. */
export const interceptFetch = (answer: (url: string, init: RequestInit | undefined) => Response | Promise<Response> | undefined): void => {
  const elsewhere = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
    answer(input instanceof Request ? input.url : String(input), init) ?? elsewhere(input, init));
};

/** Whether this process runs. One that has ended stays listed for a moment, as exiting (`E`, on a Mac) or as a zombie (`Z`) until its parent hears of it. */
export const isAlive = (pid: number): boolean => /^[^Z][^E]*$/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
