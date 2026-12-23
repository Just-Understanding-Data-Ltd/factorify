/** What the worker's tests share: programs that stand in for real ones, and a control plane that answers as told. */
import { spawnSync } from "node:child_process";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { workflow } from "@factorify/sdk";
import type { WorkflowRef } from "@factorify/sdk/protocol";
import { Effect, Schema } from "effect";
import { afterEach } from "vitest";

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
const RUNS_THE_SCRIPT_BESIDE_IT = fileURLToPath(new URL("./fake-program.sh", import.meta.url));

/**
 * Put a program called `name` in `folder` that carries out these lines of sh, and answer with its path.
 * macOS examines every new executable file before it first runs, which takes seconds on a busy machine.
 * So the executable is always the same file, and only the script it reads is new. Use this again to change
 * a program: writing to its path would write through the link, to the file every fake program shares.
 */
export const fakeProgram = (folder: string, name: string, lines: ReadonlyArray<string>): string => {
  const path = join(folder, name);
  writeFileSync(`${path}.sh`, lines.join("\n"));
  rmSync(path, { force: true });
  symlinkSync(RUNS_THE_SCRIPT_BESIDE_IT, path);
  return path;
};

/** One that has ended stays listed for a moment, as exiting (`E`, on a Mac) or as a zombie (`Z`) until its parent hears of it. */
export const isAlive = (pid: number): boolean => /^[^Z][^E]*$/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());

export const tea = workflow("tea", { version: 1, input: Schema.Struct({}) }, () => Effect.succeed("done"));

/** A claimed run of a workflow, as the control plane hands it over. */
export const claimedRun = (id: string, workflow: WorkflowRef = tea) => ({
  id,
  factory_id: "lab",
  queue_id: "default",
  arm_id: "a",
  title: id,
  current_stage: "tea",
  manifest_json: JSON.stringify({ workflow }),
  attempts: 2,
});

export interface FakeAnswer {
  readonly status?: number;
  readonly body?: Schema.Json;
}

export interface FakeCall {
  readonly path: string;
  readonly auth: string | undefined;
  readonly body: Schema.Json;
}

/** Fake control planes, closed after every test of the calling suite. */
export const fakeControlPlanes = () => {
  const closing: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closing.splice(0)) await close();
  });
  /** `answers` is asked first, by the last part of the path; what it leaves out gets a plain yes. An answer may take its time, or never come. */
  return async (answers: (operation: string, body: Schema.Json) => FakeAnswer | undefined | Promise<FakeAnswer> = () => undefined) => {
    const calls: Array<FakeCall> = [];
    const usual: Readonly<Record<string, Schema.Json>> = { claim: { job: null }, "renew-lease": { renewed: true, leaseTtlSec: 60 }, resolve: { providerId: "claude", authMode: "oauth" } };
    const server = createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        const path = (req.url ?? "").split("?")[0] ?? "";
        const body = text ? parseJson(text) : null;
        calls.push({ path, auth: req.headers.authorization, body });
        const operation = path.split("/").at(-1) ?? "";
        void Promise.resolve(answers(operation, body)).then((answer = {}) => {
          res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
          res.end(JSON.stringify(answer.body ?? usual[operation] ?? { ok: true }));
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    closing.push(
      () =>
        new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    const url = `http://127.0.0.1:${port}`;
    return { url, calls, sent: (operation: string) => calls.filter(({ path }) => path.endsWith(`/${operation}`)).map(({ body }) => body) };
  };
};
