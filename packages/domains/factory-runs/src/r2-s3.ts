import { createHash, createHmac } from "node:crypto";
import { createReadStream, openAsBlob } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Data, Effect } from "effect";

export interface R2S3Config {
  readonly accountId: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export class R2S3Error extends Data.TaggedError("R2S3Error")<{
  readonly operation: string;
  readonly message: string;
  /** Absent when no answer came. */
  readonly status?: number;
}> {}

/** R2 answered, but not with what was asked. */
const refusedByR2 = (operation: string, { bucket }: R2S3Config, status: number): R2S3Error =>
  new R2S3Error({
    operation,
    status,
    message: `R2 ${operation} returned HTTP ${status}${status === 401 || status === 403 ? `. Check the R2 key, and that it may use the bucket "${bucket}"` : ""}`,
  });

interface ListedR2Object {
  readonly key: string;
  readonly lastModifiedIso: string;
  readonly size: number;
}

const DEFAULT_R2_TIMEOUT_MS = 60_000;

const hmacSha256 = (key: Buffer | string, data: string): Buffer =>
  createHmac("sha256", key).update(data).digest();

export const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

/** The hash of a file of any size, read a piece at a time. Fails with what went wrong. */
export const sha256OfFile = (path: string): Effect.Effect<string, string> =>
  Effect.tryPromise({
    try: (signal) => {
      const hash = createHash("sha256");
      return pipeline(createReadStream(path), hash, { signal }).then(() => hash.digest("hex"));
    },
    catch: (err) => String(err),
  });

const encodeRfc3986 = (str: string): string =>
  encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const unescapeXml = (s: string): string =>
  s
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");

/** Sign a request to R2's S3 API (AWS Signature Version 4). */
export const buildR2SignedRequest = (params: {
  readonly cfg: R2S3Config;
  readonly method: "GET" | "PUT" | "DELETE" | "HEAD";
  readonly key: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly payload?: Buffer;
  /** The body's hash when the caller has it already, so a large file need not be in memory. */
  readonly payloadSha256?: string;
  readonly contentType?: string;
  readonly rangeHeader?: string;
  readonly now?: Date;
}): { readonly url: string; readonly headers: Readonly<Record<string, string>> } => {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const host = `${params.cfg.accountId}.r2.cloudflarestorage.com`;
  const encodedKey = params.key.split("/").map(encodeRfc3986).join("/");
  const canonicalUri = encodedKey ? `/${params.cfg.bucket}/${encodedKey}` : `/${params.cfg.bucket}`;

  const canonicalQuery = Object.entries(params.query ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const payloadHash = params.payloadSha256 ?? sha256Hex(params.payload ?? Buffer.alloc(0));
  const canonicalHeaders =
    `host:${host}\n` + `x-amz-content-sha256:${payloadHash}\n` + `x-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.cfg.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, "auto");
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const headers: Record<string, string> = {
    Host: host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${params.cfg.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (params.contentType) headers["Content-Type"] = params.contentType;
  if (params.rangeHeader) headers.Range = params.rangeHeader;

  const fullUrl = canonicalQuery
    ? `https://${host}${canonicalUri}?${canonicalQuery}`
    : `https://${host}${canonicalUri}`;
  return { url: fullUrl, headers };
};

/** fetch itself says only that it failed. Its cause says why, such as that there is no such address. */
const whyFailed = <E>(err: E): string => {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error && err.cause.message !== "" ? `${err.message}: ${err.cause.message}` : err.message;
};

/** Runs a request, with what goes wrong as the operation's own error. */
const r2Attempt = <A>(operation: string, work: (interrupted: AbortSignal) => Promise<A>): Effect.Effect<A, R2S3Error> =>
  Effect.tryPromise({
    try: work,
    catch: (err) => new R2S3Error({ operation, message: whyFailed(err) }),
  });

/** Lets go of a body nobody reads, so that its connection is free again. */
const drop = (res: Response): void => void res.body?.cancel().catch(() => undefined);

/** How long a file of this size may take to arrive, over the slowest link worth waiting for. */
export const transferTimeoutMs = (bytes: number): number => DEFAULT_R2_TIMEOUT_MS + Math.ceil(bytes / 500);

/** Stops a request that moves `bytes` when it is interrupted or takes far too long. */
const transferSignal = (interrupted: AbortSignal, bytes: number): AbortSignal =>
  AbortSignal.any([interrupted, AbortSignal.timeout(transferTimeoutMs(bytes))]);

interface PutTarget {
  readonly cfg: R2S3Config;
  readonly key: string;
  readonly contentType: string;
}

/** Upload a body of this hash and size. R2 refuses one that does not match the hash. */
const putR2 = (
  { cfg, key, contentType }: PutTarget,
  { sha256, bytes }: { readonly sha256: string; readonly bytes: number },
  open: () => Promise<NonNullable<RequestInit["body"]>>,
): Effect.Effect<{ readonly key: string; readonly uri: string }, R2S3Error> =>
  Effect.gen(function* () {
    const req = buildR2SignedRequest({ cfg, method: "PUT", key, payloadSha256: sha256, contentType });
    const res = yield* r2Attempt("PUT", (interrupted) =>
      open().then((body) => fetch(req.url, { method: "PUT", headers: req.headers, body, signal: transferSignal(interrupted, bytes) })),
    );
    drop(res);
    if (!res.ok) return yield* refusedByR2("PUT", cfg, res.status);
    return { key, uri: `r2://${cfg.bucket}/${key}` };
  });

export const putR2Buffer = (
  params: PutTarget & { readonly body: Buffer },
): Effect.Effect<
  { readonly key: string; readonly uri: string; readonly sha256: string; readonly bytes: number },
  R2S3Error
> => {
  const measured = { sha256: sha256Hex(params.body), bytes: params.body.byteLength };
  return putR2(params, measured, () => Promise.resolve(new Uint8Array(params.body))).pipe(Effect.map((stored) => ({ ...stored, ...measured })));
};

/** Upload a file without reading it into memory. `sha256` and `bytes` are what the caller measured. */
export const putR2File = (
  params: PutTarget & { readonly path: string; readonly sha256: string; readonly bytes: number },
): Effect.Effect<{ readonly key: string; readonly uri: string }, R2S3Error> =>
  // A blob of a file knows its length, which R2 needs, and is read as it is sent.
  putR2(params, params, () => openAsBlob(params.path));

/**
 * The hash of the bytes R2 gives back for a key, or undefined when it has no such object. `bytes` is
 * the size it should have, which sets how long the download may take.
 */
export const sha256OfR2Object = (params: {
  readonly cfg: R2S3Config;
  readonly key: string;
  readonly bytes: number;
}): Effect.Effect<string | undefined, R2S3Error> =>
  Effect.gen(function* () {
    const req = buildR2SignedRequest({ cfg: params.cfg, method: "GET", key: params.key });
    const hash = createHash("sha256");
    const status = yield* r2Attempt("GET", (interrupted) =>
      fetch(req.url, { headers: req.headers, signal: transferSignal(interrupted, params.bytes) }).then((res) =>
        res.ok && res.body
          ? res.body.pipeTo(new WritableStream({ write: (chunk) => void hash.update(chunk) })).then(() => 200)
          : (res.body?.cancel() ?? Promise.resolve()).then(() => res.status),
      ),
    );
    if (status === 200) return hash.digest("hex");
    if (status === 404) return undefined;
    return yield* refusedByR2("GET", params.cfg, status);
  });

/** Open an object as a stream. Only the wait for its headers is timed, so a long video is never cut off. */
export const openR2ObjectStream = (params: {
  readonly cfg: R2S3Config;
  readonly key: string;
  readonly method?: "GET" | "HEAD";
  readonly rangeHeader?: string;
}): Effect.Effect<
  {
    readonly status: number;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly contentRange: string | null;
    readonly contentLength: string | null;
  },
  R2S3Error
> => {
  const method = params.method ?? "GET";
  return r2Attempt(method, () => {
    const signed = buildR2SignedRequest({
      cfg: params.cfg,
      method,
      key: params.key,
      ...(params.rangeHeader ? { rangeHeader: params.rangeHeader } : {}),
    });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000);
    return fetch(signed.url, { method, headers: signed.headers, signal: ctrl.signal })
      .then((res) => {
        if (method === "HEAD") drop(res);
        return {
          status: res.status,
          body: method === "HEAD" ? null : res.body,
          contentRange: res.headers.get("content-range"),
          contentLength: res.headers.get("content-length"),
        };
      })
      .finally(() => clearTimeout(timer));
  });
};

const parseListObjectsV2Xml = (xml: string): ReadonlyArray<ListedR2Object> => {
  const out: Array<ListedR2Object> = [];
  const blockRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  for (const match of xml.matchAll(blockRe)) {
    const chunk = match[1] ?? "";
    const key = /<Key>([^<]+)<\/Key>/.exec(chunk)?.[1];
    const lastModifiedIso = /<LastModified>([^<]+)<\/LastModified>/.exec(chunk)?.[1];
    const sizeRaw = /<Size>(\d+)<\/Size>/.exec(chunk)?.[1];
    if (key && lastModifiedIso) {
      out.push({ key: unescapeXml(key), lastModifiedIso, size: Number(sizeRaw ?? "0") });
    }
  }
  return out;
};

export const parseListObjectsV2Page = (xml: string): {
  readonly objects: ReadonlyArray<ListedR2Object>;
  readonly isTruncated: boolean;
  readonly nextContinuationToken: string | null;
} => {
  const tokenRaw = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
  return {
    objects: parseListObjectsV2Xml(xml),
    isTruncated: /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml),
    nextContinuationToken: tokenRaw ? unescapeXml(tokenRaw) : null,
  };
};

/** The objects under a prefix, at most 50 pages (50,000) of them. */
export const listR2Objects = (params: {
  readonly cfg: R2S3Config;
  readonly prefix: string;
}): Effect.Effect<ReadonlyArray<ListedR2Object>, R2S3Error> =>
  Effect.gen(function* () {
    const all: Array<ListedR2Object> = [];
    let token: string | null = null;

    for (let pageIdx = 0; pageIdx < 50; pageIdx += 1) {
      const query: Record<string, string> = {
        "list-type": "2",
        "max-keys": "1000",
        prefix: params.prefix,
        ...(token ? { "continuation-token": token } : {}),
      };
      const req = buildR2SignedRequest({ cfg: params.cfg, method: "GET", key: "", query });
      const res = yield* r2Attempt("LIST", () =>
        fetch(req.url, { headers: req.headers, signal: AbortSignal.timeout(DEFAULT_R2_TIMEOUT_MS) }),
      );
      if (!res.ok) return yield* refusedByR2("LIST", params.cfg, res.status);
      const parsed = parseListObjectsV2Page(yield* r2Attempt("LIST", () => res.text()));
      all.push(...parsed.objects);
      if (!parsed.isTruncated || !parsed.nextContinuationToken) break;
      token = parsed.nextContinuationToken;
    }

    return all;
  });

export const deleteR2Object = (params: {
  readonly cfg: R2S3Config;
  readonly key: string;
}): Effect.Effect<void, R2S3Error> =>
  Effect.gen(function* () {
    const req = buildR2SignedRequest({ cfg: params.cfg, method: "DELETE", key: params.key });
    const res = yield* r2Attempt("DELETE", () =>
      fetch(req.url, { method: "DELETE", headers: req.headers, signal: AbortSignal.timeout(DEFAULT_R2_TIMEOUT_MS) }),
    );
    drop(res);
    if (!res.ok && res.status !== 404) return yield* refusedByR2("DELETE", params.cfg, res.status);
  });
