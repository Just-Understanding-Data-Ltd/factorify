import {
  decodeStorage,
  isStorageRecord,
  storageHeader,
  readStorageHeader,
  r2Wire,
  type StorageCall,
  type StorageWire,
} from "../../packages/runtime/src/storage-wire";
export interface StorageBindings {
  KV: KVNamespace;
  BUCKET: R2Bucket;
}
export async function handleStorage(
  request: Request,
  env: StorageBindings,
  prefix: string,
) {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/storage")
    return new Response(null, { status: 404 });
  const operation = readStorageHeader<StorageCall | null>(
    request.headers.get("x-storage-call") ?? "bnVsbA==",
  );
  if (
    !operation ||
    !["kv", "r2"].includes(operation.store) ||
    ![
      "get",
      "put",
      "delete",
      "list",
      "head",
      "createMultipartUpload",
      "uploadPart",
      "abort",
      "complete",
    ].includes(operation.action)
  )
    return new Response(null, { status: 400 });
  const scoped = (key: string) => {
    if (typeof key !== "string") throw new Error("A storage key is required");
    return `${prefix}/${key}`;
  };
  const strip = (key: string) => {
    if (!key.startsWith(prefix + "/"))
      throw new Error("Storage prefix mismatch");
    return key.slice(prefix.length + 1);
  };
  // Cursors are opaque capabilities tied to the caller's prefix, never shared between worktrees.
  const unwrapCursor = (cursor?: string) => {
    if (!cursor) return undefined;
    const value: StorageWire = JSON.parse(atob(cursor));
    if (!isStorageRecord(value) || value.prefix !== prefix)
      throw new Error("Cursor belongs to another worktree");
    if (typeof value.cursor !== "string") throw new Error("Invalid cursor");
    return value.cursor;
  };
  const wrapCursor = (cursor: string) =>
    btoa(JSON.stringify({ prefix, cursor }));
  if (operation.store === "kv") {
    const kv = env.KV,
      key = operation.key === undefined ? "" : scoped(operation.key);
    switch (operation.action) {
      case "get": {
        const result = await kv.getWithMetadata(key, "stream");
        return new Response(result.value, {
          headers: {
            "x-storage-missing": String(result.value === null),
            "x-storage-metadata": storageHeader(result.metadata),
          },
        });
      }
      case "put":
        await kv.put(
          key,
          request.body ?? "",
          decodeStorage<KVNamespacePutOptions>(operation.options ?? null) ??
            undefined,
        );
        return Response.json({ ok: true });
      case "delete":
        await kv.delete(key);
        return Response.json({ ok: true });
      case "list": {
        const options =
          decodeStorage<KVNamespaceListOptions>(operation.options ?? null) ??
          {};
        const { cursor: rawCursor, ...restOptions } = options;
        const unwrappedCursor = unwrapCursor(rawCursor ?? undefined);
        const result = await kv.list({
          ...restOptions,
          prefix: scoped(options.prefix ?? ""),
          ...(unwrappedCursor !== undefined ? { cursor: unwrappedCursor } : {}),
        });
        return Response.json({
          ...result,
          keys: result.keys.map((entry) => ({
            ...entry,
            name: strip(entry.name),
          })),
          ...(!result.list_complete
            ? { cursor: wrapCursor(result.cursor) }
            : {}),
        });
      }
      default:
        return new Response(null, { status: 400 });
    }
  }
  const uploads = `__tx_uploads__/${prefix}/`;
  const bucket = env.BUCKET,
    key = operation.key === undefined ? "" : scoped(operation.key);
  const respond = (object: R2Object | R2ObjectBody | null) => {
    if (!object)
      return new Response(null, { headers: { "x-storage-missing": "true" } });
    const body = "body" in object ? object.body : null;
    return new Response(body, {
      headers: {
        "x-storage-object": storageHeader(r2Wire(object, strip(object.key))),
        "x-storage-body": String(body !== null),
      },
    });
  };
  switch (operation.action) {
    case "head":
      return respond(await bucket.head(key));
    case "get":
      return respond(
        await bucket.get(
          key,
          decodeStorage<R2GetOptions>(operation.options ?? null) ?? undefined,
        ),
      );
    case "put":
      return respond(
        await bucket.put(
          key,
          request.body,
          decodeStorage<R2PutOptions>(operation.options ?? null) ?? undefined,
        ),
      );
    case "delete":
      if (!Array.isArray(operation.keys))
        return new Response(null, { status: 400 });
      await bucket.delete(operation.keys.map(scoped));
      return Response.json({ ok: true });
    case "list": {
      const options =
        decodeStorage<R2ListOptions>(operation.options ?? null) ?? {};
      const { cursor: rawCursor, ...restOptions } = options;
      const unwrappedCursor = unwrapCursor(rawCursor ?? undefined);
      const result = await bucket.list({
        ...restOptions,
        prefix: scoped(options.prefix ?? ""),
        ...(unwrappedCursor !== undefined ? { cursor: unwrappedCursor } : {}),
        ...(options.startAfter === undefined
          ? {}
          : { startAfter: scoped(options.startAfter) }),
      });
      return Response.json({
        ...result,
        objects: result.objects.map((object) =>
          r2Wire(object, strip(object.key)),
        ),
        delimitedPrefixes: result.delimitedPrefixes.map(strip),
        ...(result.truncated ? { cursor: wrapCursor(result.cursor) } : {}),
      });
    }
    case "createMultipartUpload": {
      const upload = await bucket.createMultipartUpload(
        key,
        decodeStorage<R2MultipartOptions>(operation.options ?? null) ??
          undefined,
      );
      await env.KV.put(
        uploads + upload.uploadId,
        JSON.stringify({ key: upload.key }),
      );
      return Response.json({
        key: strip(upload.key),
        uploadId: upload.uploadId,
      });
    }
    case "uploadPart":
    case "abort":
    case "complete": {
      if (!operation.uploadId) return new Response(null, { status: 400 });
      const record = await env.KV.get<{ key: string }>(
        uploads + operation.uploadId,
        "json",
      );
      if (!record || record.key !== key)
        return new Response(null, { status: 404 });
      const upload = bucket.resumeMultipartUpload(key, operation.uploadId);
      if (operation.action === "uploadPart") {
        const partNumber = operation.partNumber;
        if (partNumber === undefined)
          throw new Error("A part number is required");
        return Response.json(
          await upload.uploadPart(
            partNumber,
            request.body ?? "",
            decodeStorage<R2UploadPartOptions>(operation.options ?? null) ??
              undefined,
          ),
        );
      }
      if (operation.action === "abort") {
        await upload.abort();
        await env.KV.delete(uploads + operation.uploadId);
        return Response.json({ ok: true });
      }
      const completed = await upload.complete(operation.parts ?? []);
      await env.KV.delete(uploads + operation.uploadId);
      return respond(completed);
    }
    default:
      return new Response(null, { status: 400 });
  }
}
export async function clearStorage(env: StorageBindings, prefix: string) {
  const uploadPrefix = `__tx_uploads__/${prefix}/`;
  while (true) {
    const batch = await env.KV.list({ prefix: uploadPrefix, limit: 1000 });
    if (!batch.keys.length) break;
    for (const entry of batch.keys) {
      const record = await env.KV.get<{ key: string }>(entry.name, "json");
      if (record) {
        if (!record.key.startsWith(prefix + "/"))
          throw new Error("Multipart ownership mismatch");
        try {
          await env.BUCKET.resumeMultipartUpload(
            record.key,
            entry.name.slice(uploadPrefix.length),
          ).abort();
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !/does not exist|not found|already|NoSuchUpload/i.test(
              error.message,
            )
          )
            throw error;
        }
      }
      await env.KV.delete(entry.name);
    }
  }
  // Repeat from the start after deletion; never walk an invalidated cursor.
  while (true) {
    const batch = await env.KV.list({ prefix: prefix + "/", limit: 1000 });
    if (!batch.keys.length) break;
    await Promise.all(batch.keys.map((key) => env.KV.delete(key.name)));
  }
  while (true) {
    const batch = await env.BUCKET.list({ prefix: prefix + "/", limit: 1000 });
    if (!batch.objects.length) break;
    await env.BUCKET.delete(batch.objects.map((object) => object.key));
  }
}
