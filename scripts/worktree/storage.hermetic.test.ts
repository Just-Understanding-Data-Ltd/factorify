import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import ts from "typescript";
import { readFile } from "node:fs/promises";
import { beforeAll, afterAll, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { lock } from "proper-lockfile";
import { git } from "./lifecycle";
import { localStorageBindings } from "@tx-agent-kit/runtime";
import { ensureWorktreeContext } from "./context";
import { ensureSharedStorage, clearWorktreeStorage } from "./storage";
import { stopSharedInfrastructure } from "./infra";
let root: string, other: string;
let shared: Awaited<ReturnType<typeof ensureSharedStorage>>;
let a: NonNullable<ReturnType<typeof localStorageBindings>>, b: typeof a;
const present = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined)
    throw new Error(`Expected ${what}`);
  return value;
};
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "edge-shared-storage-"));
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.email", "test@example.test"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(join(root, ".gitignore"), "state/\n.worktrees/\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "init"]);
  other = join(root, ".worktrees/other");
  await git(root, ["worktree", "add", "-b", "other", other]);
  await Promise.all([
    ensureWorktreeContext(root),
    ensureWorktreeContext(other),
  ]);
  const pair = await Promise.all([
    ensureSharedStorage(root),
    ensureSharedStorage(other),
  ]);
  shared = pair[0];
  expect(pair[0].pid).toBe(pair[1].pid);
  const connect = (service: typeof shared) =>
    present(
      localStorageBindings({
        ENVIRONMENT: "local",
        LOCAL_STORAGE_URL: service.url,
        LOCAL_STORAGE_TOKEN: service.context.token,
      }),
      "local storage bindings",
    );
  a = connect(pair[0]);
  b = connect(pair[1]);
});
afterAll(async () => {
  if (root) {
    await stopSharedInfrastructure(root);
    if (shared) await rm(root, { recursive: true, force: true });
  }
});
it("isolates identical KV keys, values, metadata, bulk reads, streams and cursors", async () => {
  await Promise.all([
    a.KV.put("same", JSON.stringify({ owner: "a" }), {
      metadata: { tag: "a" },
      expirationTtl: 60,
    }),
    b.KV.put("same", "b"),
  ]);
  expect(await a.KV.get<{ owner: string }>("same", "json")).toEqual({
    owner: "a",
  });
  expect(await b.KV.get("same")).toBe("b");
  expect(
    (await a.KV.getWithMetadata<{ tag: string }>("same")).metadata,
  ).toEqual({ tag: "a" });
  expect(await a.KV.get("missing")).toBeNull();
  expect(await a.KV.get(["same", "missing"])).toEqual(
    new Map([
      ["same", '{"owner":"a"}'],
      ["missing", null],
    ]),
  );
  const stream = await b.KV.get("same", "stream");
  expect(await new Response(stream).text()).toBe("b");
  await a.KV.put("two", "2");
  const first = await a.KV.list({ limit: 1 });
  expect(first.list_complete).toBe(false);
  if (!first.list_complete) {
    await expect(b.KV.list({ cursor: first.cursor })).rejects.toThrow("400");
    const next = await a.KV.list({ cursor: first.cursor });
    expect(next.keys.map((key) => key.name)).toEqual(["two"]);
  }
  await a.KV.delete("same");
  expect(await a.KV.get("same")).toBeNull();
  expect(await b.KV.get("same")).toBe("b");
});
it("preserves R2 metadata, ranges, conditional writes, listings and binary bodies within its prefix", async () => {
  const bytes = new Uint8Array([0, 255, 1, 2]);
  await Promise.all([
    a.BUCKET.put("same", bytes, {
      httpMetadata: {
        contentType: "application/octet-stream",
        cacheExpiry: new Date("2030-01-01"),
      },
      customMetadata: { owner: "a" },
    }),
    b.BUCKET.put("same", "b"),
  ]);
  const object = present(await a.BUCKET.get("same"), "object same");
  expect(new Uint8Array(await object.arrayBuffer())).toEqual(bytes);
  expect(object.uploaded).toBeInstanceOf(Date);
  expect(object.httpMetadata?.cacheExpiry).toBeInstanceOf(Date);
  expect(object.customMetadata).toEqual({ owner: "a" });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  expect(headers.get("content-type")).toBe("application/octet-stream");
  expect(object.checksums.toJSON().md5).toMatch(/^[a-f0-9]{32}$/);
  expect(await present(await b.BUCKET.get("same"), "object same").text()).toBe(
    "b",
  );
  expect(
    new Uint8Array(
      await present(
        await a.BUCKET.get("same", { range: { offset: 1, length: 2 } }),
        "object range",
      ).arrayBuffer(),
    ),
  ).toEqual(new Uint8Array([255, 1]));
  const conditional = await a.BUCKET.get("same", {
    onlyIf: { etagDoesNotMatch: object.etag },
  });
  expect(conditional).not.toBeNull();
  expect(conditional).not.toHaveProperty("body");
  expect(
    await a.BUCKET.put("same", "changed", { onlyIf: { etagMatches: "wrong" } }),
  ).toBeNull();
  await a.BUCKET.put("folder/child", "nested");
  const listed = await a.BUCKET.list({ delimiter: "/" });
  expect(listed.objects.map((item) => item.key)).toEqual(["same"]);
  expect(listed.objects[0]).not.toHaveProperty("body");
  expect(listed.delimitedPrefixes).toEqual(["folder/"]);
  const first = await a.BUCKET.list({ limit: 1 });
  if (first.truncated)
    await expect(b.BUCKET.list({ cursor: first.cursor })).rejects.toThrow(
      "400",
    );
});
it("isolates multipart upload IDs and cleanup without affecting the other checkout", async () => {
  const upload = await a.BUCKET.createMultipartUpload("multipart", {
    customMetadata: { owner: "a" },
  });
  await expect(
    b.BUCKET.resumeMultipartUpload("multipart", upload.uploadId).uploadPart(
      1,
      "intrusion",
    ),
  ).rejects.toThrow();
  const part = await upload.uploadPart(1, "rendered");
  await upload.complete([part]);
  expect(
    await present(await a.BUCKET.get("multipart"), "object multipart").text(),
  ).toBe("rendered");
  expect(await b.BUCKET.get("multipart")).toBeNull();
  const abort = await a.BUCKET.createMultipartUpload("aborted");
  await abort.abort();
  await clearWorktreeStorage(root);
  expect((await a.KV.list()).keys).toEqual([]);
  expect((await a.BUCKET.list()).objects).toEqual([]);
  expect(await b.KV.get("same")).toBe("b");
  expect(await present(await b.BUCKET.get("same"), "object same").text()).toBe(
    "b",
  );
  const denied = await fetch(new URL("/storage", shared.url), {
    method: "POST",
    headers: { authorization: "Bearer invalid" },
  });
  expect(denied.status).toBe(401);
});

it("supports Unicode keys and metadata across HTTP storage boundaries", async () => {
  await a.KV.put("你好/£", "value", {
    metadata: { description: "こんにちは" },
  });
  expect(
    (await a.KV.getWithMetadata<{ description: string }>("你好/£")).metadata,
  ).toEqual({ description: "こんにちは" });
  await a.BUCKET.put("你好/file", "body", {
    customMetadata: { description: "こんにちは" },
  });
  expect((await a.BUCKET.head("你好/file"))?.customMetadata).toEqual({
    description: "こんにちは",
  });
});

it("refuses shared shutdown during active work and preserves storage across an explicit restart", async () => {
  const runtime = join(root, "state/runtime.json");
  await writeFile(
    runtime,
    JSON.stringify({
      root: shared.context.root,
      pid: process.pid,
      api: "http://127.0.0.1:8797",
      web: "http://localhost:3310",
    }),
  );
  try {
    await expect(stopSharedInfrastructure(root)).rejects.toThrow(
      "active worktree",
    );
  } finally {
    await rm(runtime);
  }
  const release = await lock(join(root, "state"), { realpath: false });
  try {
    await expect(stopSharedInfrastructure(root)).rejects.toThrow("CLI/setup");
  } finally {
    await release();
  }
  await b.KV.put("restart", "retained");
  await b.BUCKET.put("restart", "retained");
  const previous = shared;
  await stopSharedInfrastructure(root);
  await stopSharedInfrastructure(root);
  shared = await ensureSharedStorage(root);
  expect(shared.pid).not.toBe(previous.pid);
  expect(shared.url).toBe(previous.url);
  expect(await b.KV.get("restart")).toBe("retained");
  expect(
    await present(await b.BUCKET.get("restart"), "object restart").text(),
  ).toBe("retained");
});

it("uses the same scoped bindings from a real Cloudflare Worker, including streaming R2 responses", async () => {
  const compile = async (path: URL) =>
    ts.transpileModule(await readFile(path, "utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
      },
    }).outputText;
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      name: "storage-worker-contract",
      compatibilityDate: "2026-09-30",
      bindings: {
        ENVIRONMENT: "local",
        LOCAL_STORAGE_URL: shared.url,
        LOCAL_STORAGE_TOKEN: shared.context.token,
      },
      modules: [
        {
          type: "ESModule",
          path: "entry.js",
          contents: `import {localStorageBindings} from "./local-storage.js"; export default {async fetch(request,env) { const bindings=localStorageBindings(env); await bindings.KV.put("from-worker","worker-value"); await bindings.BUCKET.put("from-worker",request.body,{customMetadata:{source:"worker"}}); const object=await bindings.BUCKET.get("from-worker"); return new Response(object.body,{headers:{"x-kv":await bindings.KV.get("from-worker")}}); }}`,
        },
        {
          type: "ESModule",
          path: "local-storage.js",
          contents: (
            await compile(
              new URL(
                "../../packages/runtime/src/local-storage.ts",
                import.meta.url,
              ),
            )
          )
            .replace("./storage-wire", "./storage-wire.js")
            .replace("./url", "./url.js"),
        },
        {
          type: "ESModule",
          path: "url.js",
          contents: await compile(
            new URL("../../packages/runtime/src/url.ts", import.meta.url),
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
  try {
    const response = await runtime.dispatchFetch("http://worker.test", {
      method: "PUT",
      body: "worker-render",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-kv")).toBe("worker-value");
    expect(await response.text()).toBe("worker-render");
    expect(
      await present(
        await a.BUCKET.get("from-worker"),
        "object from-worker",
      ).text(),
    ).toBe("worker-render");
    expect(await b.BUCKET.get("from-worker")).toBeNull();
  } finally {
    await runtime.dispose();
  }
});
