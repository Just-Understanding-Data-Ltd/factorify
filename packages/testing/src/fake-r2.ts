/** Cloudflare R2 for tests, without an account. */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { onTestFinished } from "vitest";

/** The settings that reach it. */
export const fakeR2Config = { accountId: "acct", bucket: "media", accessKeyId: "id", secretAccessKey: "secret" };

/**
 * R2 on localhost. It keeps what it is sent in `objects` and refuses a body that does not match its
 * hash, as R2 does; it can list them and delete them too. `requests` holds each request as `PUT <key>`. Give `fetch` to `vi.stubGlobal`:
 * it sends what is meant for R2 here, and everything else where it was going. It closes with the test.
 */
export const openFakeR2 = async () => {
  const objects = new Map<string, Buffer>();
  const storedAt = new Map<string, string>();
  const store = (key: string, body: Buffer, at = new Date().toISOString()) => {
    objects.set(key, body);
    storedAt.set(key, at);
  };
  const listing = (prefix: string) =>
    [...objects]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, body]) => `<Contents><Key>${key}</Key><LastModified>${storedAt.get(key)}</LastModified><Size>${body.length}</Size></Contents>`)
      .join("");
  const requests: Array<string> = [];
  const behaviour: {
    /** Answers with this status instead. */
    refuse?: ((method: string, key: string) => number | undefined) | undefined;
    /** What a download gives instead of what was kept. */
    corrupt?: ((bytes: Buffer) => Buffer) | undefined;
    /** Answers nothing until this is done. */
    hold?: Promise<void> | undefined;
    /** Runs once an upload has been kept, before it is answered. */
    onStored?: ((key: string) => void) | undefined;
  } = {};
  const server = createServer((req, res) => {
    const method = req.method ?? "";
    const { pathname, searchParams } = new URL(req.url ?? "", "http://127.0.0.1");
    const key = decodeURIComponent(pathname).replace(`/${fakeR2Config.bucket}/`, "");
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      requests.push(`${method} ${key}`);
      await behaviour.hold;
      const body = Buffer.concat(chunks);
      const kept = objects.get(key);
      const mismatch = method === "PUT" && req.headers["x-amz-content-sha256"] !== createHash("sha256").update(body).digest("hex");
      const refusal = behaviour.refuse?.(method, key) ?? (mismatch ? 400 : undefined);
      if (refusal === undefined && method === "PUT") {
        store(key, body);
        behaviour.onStored?.(key);
        res.writeHead(200).end();
      } else if (refusal === undefined && method === "GET" && searchParams.has("list-type")) {
        res.writeHead(200).end(`<ListBucketResult>${listing(searchParams.get("prefix") ?? "")}</ListBucketResult>`);
      } else if (refusal === undefined && method === "DELETE") {
        objects.delete(key);
        res.writeHead(204).end();
      } else if (refusal === undefined && kept) {
        res.writeHead(200).end(behaviour.corrupt?.(kept) ?? kept);
      } else res.writeHead(refusal ?? 404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const elsewhere = globalThis.fetch;
  return {
    objects,
    /** Puts an object there as if it had been uploaded at this time. */
    store,
    requests,
    behaviour,
    uploads: () => requests.filter((request) => request.startsWith("PUT ")).map((request) => request.slice(4)),
    fetch: (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== `${fakeR2Config.accountId}.r2.cloudflarestorage.com`) return elsewhere(input, init);
      const headers = new Headers(init?.headers);
      headers.delete("host");
      return elsewhere(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { ...init, headers });
    },
  };
};
