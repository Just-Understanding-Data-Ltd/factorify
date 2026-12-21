import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const assertContainedPath = (rootDir: string, key: string): string => {
  const root = resolve(rootDir);
  const safeKey = key.replace(/^\/+/, "").split("/").filter((seg) => seg !== "" && seg !== "." && seg !== "..").join("/");
  return resolve(root, safeKey);
};
import { Data, Effect } from "effect";

export type StorageBackendKind = "local-fs" | "cloudflare-r2";

export interface StoredObject {
  readonly backend: StorageBackendKind;
  readonly key: string;
  readonly uri: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly uploadedAt: string;
}

export class StorageAdapterError extends Data.TaggedError("StorageAdapterError")<{
  readonly backend: StorageBackendKind;
  readonly message: string;
}> {}

export interface StorageAdapter {
  readonly kind: StorageBackendKind;
  readonly putFile: (params: {
    readonly localPath: string;
    readonly key: string;
    readonly contentType: string;
    readonly expectedSha256?: string;
  }) => Effect.Effect<StoredObject, StorageAdapterError>;
  readonly exists: (
    key: string,
  ) => Effect.Effect<boolean, StorageAdapterError>;
  readonly deleteObject: (
    key: string,
  ) => Effect.Effect<void, StorageAdapterError>;
}

const formatError = (err: Error | string): string =>
  err instanceof Error ? err.message : String(err);

const toStorageError = (backend: StorageBackendKind, err: Error | string) =>
  new StorageAdapterError({
    backend,
    message: formatError(err),
  });

const readSha256AndSize = (
  backend: StorageBackendKind,
  localPath: string,
): Effect.Effect<{ readonly sha256: string; readonly bytes: number }, StorageAdapterError> =>
  Effect.tryPromise({
    try: () => readFile(localPath),
    catch: (err) => toStorageError(backend, err instanceof Error ? err : String(err)),
  }).pipe(
    Effect.map((buf) => ({
      sha256: createHash("sha256").update(buf).digest("hex"),
      bytes: buf.byteLength,
    })),
  );

const verifyExpectedSha = (
  backend: StorageBackendKind,
  localPath: string,
  actualSha256: string,
  expectedSha256?: string,
): Effect.Effect<void, StorageAdapterError> =>
  expectedSha256 && actualSha256 !== expectedSha256
    ? Effect.fail(
        new StorageAdapterError({
          backend,
          message: `SHA-256 mismatch for ${localPath}: expected ${expectedSha256}, got ${actualSha256}`,
        }),
      )
    : Effect.void;

export const makeLocalFsStorageAdapter = (rootDir: string): StorageAdapter => ({
  kind: "local-fs",
  putFile: ({ localPath, key, expectedSha256 }) =>
    Effect.gen(function* () {
      const meta = yield* readSha256AndSize("local-fs", localPath);
      yield* verifyExpectedSha("local-fs", localPath, meta.sha256, expectedSha256);
      const dest = assertContainedPath(rootDir, key);
      yield* Effect.tryPromise({
        try: () => mkdir(dirname(dest), { recursive: true }),
        catch: (err) => toStorageError("local-fs", err instanceof Error ? err : String(err)),
      });
      yield* Effect.tryPromise({
        try: () => copyFile(localPath, dest),
        catch: (err) => toStorageError("local-fs", err instanceof Error ? err : String(err)),
      });
      return {
        backend: "local-fs" as const,
        key,
        uri: `file://${dest}`,
        sha256: meta.sha256,
        bytes: meta.bytes,
        uploadedAt: new Date().toISOString(),
      };
    }),
  exists: (key) =>
    Effect.tryPromise({
      try: () => stat(assertContainedPath(rootDir, key)).then(() => true, () => false),
      catch: (err) => toStorageError("local-fs", err instanceof Error ? err : String(err)),
    }),
  deleteObject: (key) =>
    Effect.tryPromise({
      try: () => rm(assertContainedPath(rootDir, key), { force: true }),
      catch: (err) => toStorageError("local-fs", err instanceof Error ? err : String(err)),
    }),
});

export interface R2AdapterConfig {
  readonly bucket: string;
  readonly accountId: string;
  readonly publicBaseUrl?: string;
  readonly execWrangler?: (
    args: ReadonlyArray<string>,
  ) => Promise<{ readonly ok: boolean; readonly stderr: string }>;
}

const runWranglerEffect = (
  cfg: R2AdapterConfig,
  args: ReadonlyArray<string>,
): Effect.Effect<{ readonly ok: boolean; readonly stderr: string }, StorageAdapterError> => {
  const { execWrangler } = cfg;
  return execWrangler
    ? Effect.tryPromise({
        try: () => execWrangler(args),
        catch: (err) => toStorageError("cloudflare-r2", err instanceof Error ? err : String(err)),
      })
    : Effect.callback<{ readonly ok: boolean; readonly stderr: string }>((resume) => {
        execFile(
          "wrangler",
          [...args],
          { env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: cfg.accountId } },
          (err, _out, stderr) => {
            resume(
              Effect.succeed({
                ok: !err,
                stderr: stderr || (err ? err.message : ""),
              }),
            );
          },
        );
      });
};

export const makeR2StorageAdapter = (cfg: R2AdapterConfig): StorageAdapter => ({
  kind: "cloudflare-r2",
  putFile: ({ localPath, key, contentType, expectedSha256 }) =>
    Effect.gen(function* () {
      const meta = yield* readSha256AndSize("cloudflare-r2", localPath);
      yield* verifyExpectedSha("cloudflare-r2", localPath, meta.sha256, expectedSha256);
      const res = yield* runWranglerEffect(cfg, [
        "r2",
        "object",
        "put",
        `${cfg.bucket}/${key}`,
        "--file",
        localPath,
        "--content-type",
        contentType,
        "--remote",
      ]);
      if (!res.ok) {
        return yield* new StorageAdapterError({
          backend: "cloudflare-r2",
          message: `wrangler r2 put failed: ${res.stderr.slice(0, 300)}`,
        });
      }
      const base = cfg.publicBaseUrl?.replace(/\/$/, "");
      return {
        backend: "cloudflare-r2" as const,
        key,
        uri: base ? `${base}/${key}` : `r2://${cfg.bucket}/${key}`,
        sha256: meta.sha256,
        bytes: meta.bytes,
        uploadedAt: new Date().toISOString(),
      };
    }),
  exists: (key) =>
    runWranglerEffect(cfg, [
      "r2",
      "object",
      "get",
      `${cfg.bucket}/${key}`,
      "--pipe",
      "--remote",
    ]).pipe(Effect.map((res) => res.ok)),
  deleteObject: (key) =>
    Effect.gen(function* () {
      const res = yield* runWranglerEffect(cfg, [
        "r2",
        "object",
        "delete",
        `${cfg.bucket}/${key}`,
        "--remote",
      ]);
      if (!res.ok) {
        return yield* new StorageAdapterError({
          backend: "cloudflare-r2",
          message: `wrangler r2 delete failed: ${res.stderr.slice(0, 300)}`,
        });
      }
    }),
});

export interface PruneReport {
  readonly backup: StoredObject;
  readonly removedDirs: ReadonlyArray<string>;
  readonly freedBytes: number;
}

const dirSizeEffect = (dir: string): Effect.Effect<number> =>
  Effect.gen(function* () {
    const entries = yield* Effect.tryPromise({
      try: () => readdir(dir, { withFileTypes: true }),
      catch: () => "readdir-failed",
    }).pipe(Effect.catch(() => Effect.succeed([])));
    let total = 0;
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        total += yield* dirSizeEffect(full);
      } else if (entry.isFile()) {
        const size = yield* Effect.tryPromise({
          try: () => stat(full).then((s) => s.size),
          catch: () => "stat-failed",
        }).pipe(Effect.catch(() => Effect.succeed(0)));
        total += size;
      }
    }
    return total;
  });

export const backupAndPruneRun = (params: {
  readonly adapter: StorageAdapter;
  readonly finalArtifactPath: string;
  readonly storageKey: string;
  readonly contentType: string;
  readonly intermediateDirs: ReadonlyArray<string>;
}): Effect.Effect<PruneReport, StorageAdapterError> =>
  Effect.gen(function* () {
    const backup = yield* params.adapter.putFile({
      localPath: params.finalArtifactPath,
      key: params.storageKey,
      contentType: params.contentType,
    });
    const removedDirs: Array<string> = [];
    let freedBytes = 0;
    for (const dir of params.intermediateDirs) {
      const sz = yield* dirSizeEffect(dir);
      if (sz > 0) {
        yield* Effect.tryPromise({
          try: () => rm(dir, { recursive: true, force: true }),
          catch: (e) =>
            new StorageAdapterError({
              backend: params.adapter.kind,
              message: `prune failed for ${dir}: ${String(e)}`,
            }),
        });
        removedDirs.push(dir);
        freedBytes += sz;
      }
    }
    return { backup, removedDirs, freedBytes };
  });
