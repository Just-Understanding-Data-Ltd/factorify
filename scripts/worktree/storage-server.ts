import { createServer } from "node:http";
import { Readable } from "node:stream";
import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import ts from "typescript";
import { randomBytes } from "node:crypto";
import { repositoryIdentity, registeredContexts, atomicJson } from "./context";

const root = process.argv[2],
  identity = await repositoryIdentity(root);
if (identity.root !== identity.primary)
  throw new Error("Start shared storage from the primary checkout");
const directory = join(identity.shared, "storage");
await mkdir(directory, { recursive: true, mode: 0o700 });
const master = Buffer.from(randomBytes(32)).toString("hex");
const compile = async (path: URL) =>
  ts.transpileModule(await readFile(path, "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
const runtime = new Miniflare(
  convertV4MiniflareOptions({
    name: `tx-storage-${identity.project}`,
    cf: false,
    telemetry: { enabled: false },
    host: "127.0.0.1",
    port: 0,
    compatibilityDate: "2026-09-30",
    resourcePersistencePath: join(directory, "v3"),
    kvNamespaces: { KV: "shared-local-kv" },
    r2Buckets: { BUCKET: "shared-local-r2" },
    bindings: { MASTER: master },
    modules: [
      {
        type: "ESModule",
        path: "storage-entry.js",
        contents: (
          await compile(new URL("./storage-entry.ts", import.meta.url))
        ).replace("./storage-handler", "./storage-handler.js"),
      },
      {
        type: "ESModule",
        path: "storage-handler.js",
        contents: (
          await compile(new URL("./storage-handler.ts", import.meta.url))
        ).replace(
          "../../packages/runtime/src/storage-wire",
          "./storage-wire.js",
        ),
      },
      {
        type: "ESModule",
        path: "storage-wire.js",
        contents: await compile(
          new URL(
            "../../packages/runtime/src/storage-wire.ts",
            import.meta.url,
          ),
        ),
      },
    ],
  }),
);
await runtime.ready;
const server = createServer(
  { maxHeaderSize: 1024 * 1024 },
  async (incoming, outgoing) => {
    try {
      const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health" && incoming.method === "GET") {
        outgoing.setHeader("content-type", "application/json");
        outgoing.end(
          JSON.stringify({
            service: "tx-worktree-storage",
            protocol: 1,
            project: identity.project,
            root: identity.primary,
            pid: process.pid,
          }),
        );
        return;
      }
      const token =
        incoming.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const context = (await registeredContexts(root)).find(
        (candidate) =>
          token.length === candidate.token.length &&
          timingSafeEqual(Buffer.from(token), Buffer.from(candidate.token)),
      );
      if (!context) {
        outgoing.writeHead(401);
        outgoing.end();
        return;
      }
      const headers = new Headers(
        Object.entries(incoming.headers).flatMap(([key, value]): [string, string][] =>
          value === undefined
            ? []
            : [[key, Array.isArray(value) ? value.join(",") : value]],
        ),
      );
      headers.set("x-storage-prefix", context.prefix);
      headers.set("x-storage-master", master);
      const response = await runtime.dispatchFetch(url.href, {
        method: incoming.method ?? "GET",
        headers: Object.fromEntries(headers),
        ...(incoming.method === "GET" || incoming.method === "HEAD"
          ? {}
          : { body: Readable.toWeb(incoming) }),
        duplex: "half",
      });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) {
        const reader = response.body.getReader();
        try {
          while (true) {
            const result = await reader.read();
            if (result.done) break;
            if (!outgoing.write(result.value)) await once(outgoing, "drain");
          }
        } finally {
          reader.releaseLock();
        }
      }
      outgoing.end();
    } catch (error) {
      console.error(
        "Local storage request failed",
        error instanceof Error ? error.name : "InvalidRequest",
      );
      if (!outgoing.headersSent) outgoing.writeHead(400);
      outgoing.end();
    }
  },
);
server.requestTimeout = 60000;
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(Number(process.argv[3] ?? 0), "127.0.0.1", resolve);
});
const address = server.address();
if (!address || typeof address === "string")
  throw new Error("Storage address unavailable");
const record = join(identity.shared, "storage.json");
await atomicJson(record, {
  pid: process.pid,
  root: identity.primary,
  project: identity.project,
  url: `http://127.0.0.1:${address.port}`,
  source: import.meta.filename,
});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await runtime.dispose();
};
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
