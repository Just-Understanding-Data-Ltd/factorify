// Local storage transport preserves dates, binary values and Headers without widening domain contracts.
// The storage server bundles this file on its own, so it must not import packages.
export type StorageWire =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<StorageWire>
  | { readonly [key: string]: StorageWire };
/** A wire object (not null, not an array). ReadonlyArray does not narrow through Array.isArray. */
export const isStorageRecord = (
  value: StorageWire,
): value is { readonly [key: string]: StorageWire } =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export function encodeStorage<Value>(value: Value): StorageWire {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number"
  )
    return value;
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Headers)
    return { $headers: Array.from(value.entries()) };
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return { $bytes: btoa(binary) };
  }
  if (Array.isArray(value)) return value.map(encodeStorage);
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([, entry]) => entry !== undefined && typeof entry !== "function",
        )
        .map(([key, entry]) => [key, encodeStorage(entry)]),
    );
  throw new Error("Unsupported local storage transport value");
}
const isWireArray = (
  entry: StorageWire | undefined,
): entry is ReadonlyArray<StorageWire> => Array.isArray(entry);
const isHeaderEntries = (
  entry: StorageWire | undefined,
): entry is ReadonlyArray<readonly [string, string]> =>
  isWireArray(entry) &&
  entry.every(
    (pair) =>
      isWireArray(pair) &&
      pair.length === 2 &&
      typeof pair[0] === "string" &&
      typeof pair[1] === "string",
  );
export function decodeStorage<Value>(value: StorageWire): Value {
  const revive = (
    entry: StorageWire,
  ): object | string | number | boolean | null => {
    if (entry === null || typeof entry !== "object") return entry;
    if (isWireArray(entry)) return entry.map(revive);
    if (typeof entry.$date === "string") return new Date(entry.$date);
    if (typeof entry.$bytes === "string")
      return Uint8Array.from(atob(entry.$bytes), (char) => char.charCodeAt(0))
        .buffer;
    const headers = entry.$headers;
    if (isHeaderEntries(headers))
      return new Headers(headers.map(([name, value]) => [name, value]));
    return Object.fromEntries(
      Object.entries(entry).map(([key, child]) => [key, revive(child)]),
    );
  };
  return revive(value) as Value;
}
export interface StorageCall {
  store: "kv" | "r2";
  action:
    | "get"
    | "put"
    | "delete"
    | "list"
    | "head"
    | "createMultipartUpload"
    | "uploadPart"
    | "abort"
    | "complete";
  key?: string;
  keys?: string[];
  options?: StorageWire;
  uploadId?: string;
  partNumber?: number;
  parts?: R2UploadedPart[];
}
export function r2Wire(object: R2Object, key = object.key) {
  return encodeStorage({
    key,
    version: object.version,
    size: object.size,
    etag: object.etag,
    httpEtag: object.httpEtag,
    uploaded: object.uploaded,
    httpMetadata: object.httpMetadata,
    customMetadata: object.customMetadata,
    range: object.range,
    storageClass: object.storageClass,
    ssecKeyMd5: object.ssecKeyMd5,
    checksums: {
      md5: object.checksums.md5,
      sha1: object.checksums.sha1,
      sha256: object.checksums.sha256,
      sha384: object.checksums.sha384,
      sha512: object.checksums.sha512,
    },
  });
}
export function r2Object(raw: StorageWire, response?: Response): R2ObjectBody {
  const value = decodeStorage<Omit<R2Object, "writeHttpMetadata">>(raw);
  const binary = value.checksums;
  const checksums: R2Checksums = {
    ...binary,
    toJSON: () =>
      Object.fromEntries(
        Object.entries(binary).flatMap(([key, bytes]) =>
          bytes instanceof ArrayBuffer
            ? [
                [
                  key,
                  Array.from(new Uint8Array(bytes), (byte) =>
                    byte.toString(16).padStart(2, "0"),
                  ).join(""),
                ],
              ]
            : [],
        ),
      ),
  };
  const body = response ?? new Response(null);
  return {
    ...value,
    checksums,
    writeHttpMetadata: (headers) => {
      for (const [name, header] of Object.entries(value.httpMetadata ?? {})) {
        const names: Record<string, string> = {
          contentType: "content-type",
          contentLanguage: "content-language",
          contentDisposition: "content-disposition",
          contentEncoding: "content-encoding",
          cacheControl: "cache-control",
          cacheExpiry: "expires",
        };
        headers.set(
          names[name],
          header instanceof Date ? header.toUTCString() : header,
        );
      }
    },
    get body() {
      // A metadata-only response has no body; expose an empty, closed stream.
      return (
        body.body ??
        new ReadableStream({
          start: (controller) => controller.close(),
        })
      );
    },
    get bodyUsed() {
      return body.bodyUsed;
    },
    arrayBuffer: () => body.arrayBuffer(),
    bytes: async () => new Uint8Array(await body.arrayBuffer()),
    text: () => body.text(),
    json: <T>() => body.json<T>(),
    blob: () => body.blob(),
  };
}

/** HTTP header values are ASCII; storage keys and metadata may contain Unicode. */
export function storageHeader<Value>(value: Value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}
export function readStorageHeader<Value>(header: string): Value {
  return JSON.parse(
    new TextDecoder().decode(
      Uint8Array.from(atob(header), (char) => char.charCodeAt(0)),
    ),
  ) as Value;
}

/** Metadata-only R2 results must not expose a body or body reader methods. */
export function r2Head(raw: StorageWire): R2Object {
  const object = r2Object(raw);
  const {
    body: _body,
    bodyUsed: _used,
    text: _text,
    json: _json,
    blob: _blob,
    bytes: _bytes,
    arrayBuffer: _arrayBuffer,
    ...head
  } = object;
  return { ...head, writeHttpMetadata: object.writeHttpMetadata };
}
