import { isLocalhostUrl } from "./url";
import {
  encodeStorage,
  storageHeader,
  readStorageHeader,
  r2Object,
  r2Head,
  type StorageCall,
  type StorageWire,
} from "./storage-wire";
export interface LocalStorageConfig {
  LOCAL_STORAGE_URL?: string;
  LOCAL_STORAGE_TOKEN?: string;
  WORKTREE_ID?: string;
  ENVIRONMENT: string;
}
// fetch cannot send a view over a SharedArrayBuffer, so such views are copied.
const toBody = (
  value: string | ArrayBuffer | ArrayBufferView | Blob | ReadableStream,
): BodyInit => {
  if (!ArrayBuffer.isView(value)) return value;
  const { buffer, byteOffset, byteLength } = value;
  if (buffer instanceof ArrayBuffer)
    return new Uint8Array(buffer, byteOffset, byteLength);
  const copy = new Uint8Array(byteLength);
  copy.set(new Uint8Array(buffer, byteOffset, byteLength));
  return copy;
};

const requiredHeader = (response: Response, name: string): string => {
  const value = response.headers.get(name);
  if (value === null)
    throw new Error(`Local storage response is missing ${name}`);
  return value;
};

// Response bodies are JSON, so they are read as StorageWire and checked field by field.
type WireRecord = { readonly [key: string]: StorageWire };
const isWireRecord = (value: StorageWire): value is WireRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isWireList = (value: StorageWire): value is ReadonlyArray<StorageWire> =>
  Array.isArray(value);
const invalidResponse = (action: string) =>
  new Error(`Local storage ${action} returned an invalid response`);
const readWire = (response: Response) => response.json<StorageWire>();

const uploadedPart = (raw: StorageWire): R2UploadedPart => {
  if (
    !isWireRecord(raw) ||
    typeof raw.partNumber !== "number" ||
    typeof raw.etag !== "string"
  )
    throw invalidResponse("uploadPart");
  return { partNumber: raw.partNumber, etag: raw.etag };
};

const multipartUploadId = (raw: StorageWire): string => {
  if (!isWireRecord(raw) || typeof raw.uploadId !== "string")
    throw invalidResponse("createMultipartUpload");
  return raw.uploadId;
};

const objectList = (raw: StorageWire): R2Objects => {
  if (!isWireRecord(raw)) throw invalidResponse("list");
  const { objects, delimitedPrefixes, truncated, cursor } = raw;
  if (!isWireList(objects) || !isWireList(delimitedPrefixes))
    throw invalidResponse("list");
  const prefixes = delimitedPrefixes.flatMap((prefix) =>
    typeof prefix === "string" ? [prefix] : [],
  );
  const heads = objects.map((object) => r2Head(object));
  if (truncated === true && typeof cursor === "string")
    return {
      objects: heads,
      delimitedPrefixes: prefixes,
      truncated: true,
      cursor,
    };
  if (truncated === false)
    return { objects: heads, delimitedPrefixes: prefixes, truncated: false };
  throw invalidResponse("list");
};

export function localStorageBindings(
  config: LocalStorageConfig,
): { KV: KVNamespace; BUCKET: R2Bucket } | undefined {
  if (!config.LOCAL_STORAGE_URL && !config.LOCAL_STORAGE_TOKEN) return;
  if (
    config.ENVIRONMENT !== "local" ||
    !config.LOCAL_STORAGE_URL ||
    !config.LOCAL_STORAGE_TOKEN ||
    !isLocalhostUrl(config.LOCAL_STORAGE_URL)
  )
    throw new Error(
      "Shared storage requires a local endpoint and worktree credentials",
    );
  const call = async (operation: StorageCall, value?: BodyInit | null) => {
    const response = await fetch(
      new URL("/storage", config.LOCAL_STORAGE_URL),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.LOCAL_STORAGE_TOKEN}`,
          "x-storage-call": storageHeader(operation),
        },
        ...(value !== undefined ? { body: value } : {}),
        signal: AbortSignal.timeout(60000),
        ...(value instanceof ReadableStream ? { duplex: "half" } : {}),
      },
    );
    if (!response.ok)
      throw new Error(
        `Local storage ${operation.store}.${operation.action} failed (${response.status})`,
      );
    return response;
  };
  const getOne = async <T>(
    keys: string,
    options?:
      | "text"
      | "json"
      | "arrayBuffer"
      | "stream"
      | KVNamespaceGetOptions<"text" | "json" | "arrayBuffer" | "stream">,
    metadata = false,
  ) => {
    const response = await call({ store: "kv", action: "get", key: keys }),
      type = typeof options === "string" ? options : options?.type;
    const value =
      response.headers.get("x-storage-missing") === "true"
        ? null
        : type === "json"
          ? await response.json<T>()
          : type === "arrayBuffer"
            ? await response.arrayBuffer()
            : type === "stream"
              ? response.body
              : await response.text();
    return metadata
      ? {
          value,
          metadata: readStorageHeader<T | null>(
            requiredHeader(response, "x-storage-metadata"),
          ),
          cacheStatus: null,
        }
      : value;
  };
  const kvGet = <T>(
    keys: string | string[],
    options?: Parameters<typeof getOne>[1],
    metadata = false,
  ) =>
    Array.isArray(keys)
      ? Promise.all(
          keys.map(
            async (key) =>
              [key, await getOne<T>(key, options, metadata)] as const,
          ),
        ).then((entries) => new Map(entries))
      : getOne<T>(keys, options, metadata);
  const KV: KVNamespace = {
    get: kvGet as KVNamespace["get"],
    getWithMetadata: ((
      keys: string | string[],
      options?: Parameters<typeof getOne>[1],
    ) => kvGet(keys, options, true)) as KVNamespace["getWithMetadata"],
    put: async (key, value, options) => {
      await call(
        { store: "kv", action: "put", key, options: encodeStorage(options) },
        toBody(value),
      );
    },
    delete: async (key) => {
      await call({ store: "kv", action: "delete", key });
    },
    list: (async (options?: KVNamespaceListOptions) =>
      (
        await call({
          store: "kv",
          action: "list",
          options: encodeStorage(options),
        })
      ).json()) as KVNamespace["list"],
  };
  const objectResponse = async (
    response: Response,
  ): Promise<R2Object | R2ObjectBody | null> => {
    if (response.headers.get("x-storage-missing") === "true") return null;
    const metadata = readStorageHeader<StorageWire>(
      requiredHeader(response, "x-storage-object"),
    );
    const object = r2Object(metadata, response);
    if (response.headers.get("x-storage-body") === "true") return object;
    return r2Head(metadata);
  };
  const multipart = (key: string, uploadId: string): R2MultipartUpload => ({
    key,
    uploadId,
    uploadPart: async (partNumber, value, options) =>
      uploadedPart(
        await readWire(
          await call(
            {
              store: "r2",
              action: "uploadPart",
              key,
              uploadId,
              partNumber,
              options: encodeStorage(options),
            },
            toBody(value),
          ),
        ),
      ),
    abort: async () => {
      await call({ store: "r2", action: "abort", key, uploadId });
    },
    complete: async (parts) => {
      const object = await objectResponse(
        await call({ store: "r2", action: "complete", key, uploadId, parts }),
      );
      if (!object)
        throw new Error(
          `Local storage completed upload ${uploadId} is missing`,
        );
      return object;
    },
  });
  const BUCKET: R2Bucket = {
    head: (key) =>
      call({ store: "r2", action: "head", key }).then(objectResponse),
    get: ((key: string, options?: R2GetOptions) =>
      call({
        store: "r2",
        action: "get",
        key,
        options: encodeStorage(options),
      }).then(objectResponse)) as R2Bucket["get"],
    put: ((key: string, value: BodyInit | null, options?: R2PutOptions) =>
      call(
        { store: "r2", action: "put", key, options: encodeStorage(options) },
        value,
      ).then(objectResponse)) as R2Bucket["put"],
    delete: async (keys) => {
      await call({
        store: "r2",
        action: "delete",
        keys: typeof keys === "string" ? [keys] : keys,
      });
    },
    list: async (options) => {
      return objectList(
        await readWire(
          await call({
            store: "r2",
            action: "list",
            options: encodeStorage(options),
          }),
        ),
      );
    },
    createMultipartUpload: async (key, options) => {
      const uploadId = multipartUploadId(
        await readWire(
          await call({
            store: "r2",
            action: "createMultipartUpload",
            key,
            options: encodeStorage(options),
          }),
        ),
      );
      return multipart(key, uploadId);
    },
    resumeMultipartUpload: multipart,
  };
  return { KV, BUCKET };
}
