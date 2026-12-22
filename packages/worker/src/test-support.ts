/** A control plane that answers as a test tells it, and remembers what the worker sent. */
import { createServer } from "node:http";
import { Schema } from "effect";
import { afterEach } from "vitest";

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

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
  /** `answers` is asked first, by the last part of the path; what it leaves out gets a plain yes. */
  return async (answers: (operation: string, body: Schema.Json) => FakeAnswer | undefined = () => undefined) => {
    const calls: Array<FakeCall> = [];
    const usual: Readonly<Record<string, Schema.Json>> = { claim: { job: null }, "renew-lease": { renewed: true, leaseTtlSec: 60 } };
    const server = createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        const path = (req.url ?? "").split("?")[0] ?? "";
        const body = text ? parseJson(text) : null;
        calls.push({ path, auth: req.headers.authorization, body });
        const operation = path.split("/").at(-1) ?? "";
        const answer = answers(operation, body) ?? {};
        res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(answer.body ?? usual[operation] ?? { ok: true }));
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
