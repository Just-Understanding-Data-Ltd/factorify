import type { IncomingMessage } from "node:http";
import { Effect } from "effect";
import { ControlPlaneError, type ControlPlaneDeps, locateForWorker, receiveRunFile } from "@tx-agent-kit/application/control-plane";
import { type HttpCtx, sendJson } from "./http-ctx";
import { sendArtifact } from "./routes-transport";
import { type ControlPlaneTokens, safeDecodePathSegment, verifyWorker } from "./http-security";

const RUN_FILE_PATH = /^\/v1\/workers\/([^/]+)\/runs\/([^/]+)\/files\/([^/]+)$/;

const PUBLISHED_FILE_PATH = /^\/v1\/workers\/([^/]+)\/runs\/([^/]+)\/published-file$/;

/** After a refusal, how much of the file is read and thrown away so the worker can read the answer. */
const MAX_DISCARDED_BYTES = 64 * 1024 * 1024;

/** Whether the body is a file to stream, which must not be read into memory first. */
export const isRunFileUpload = (method: string, pathname: string): boolean => method === "PUT" && RUN_FILE_PATH.test(pathname);

const discardRest = (req: IncomingMessage): void => {
  let discarded = 0;
  req.on("data", (chunk: Buffer) => {
    discarded += chunk.byteLength;
    if (discarded > MAX_DISCARDED_BYTES) req.destroy();
  });
  // The worker may hang up once it has read the answer.
  req.on("error", () => undefined);
  req.resume();
};

const header = (value: string | ReadonlyArray<string> | undefined): string | undefined => (typeof value === "string" ? value : undefined);

/** PUT /v1/workers/:workerId/runs/:runId/files/:name?attempt=N, for workers only. */
export const handleRunFileUpload = (
  ctx: HttpCtx,
  deps: Pick<ControlPlaneDeps, "db" | "configStore" | "artifactsRoot" | "r2Config" | "runArtifacts">,
  tokens: ControlPlaneTokens,
): Effect.Effect<boolean, ControlPlaneError> =>
  Effect.gen(function* () {
    if (ctx.method !== "PUT") return false;
    const [, worker, run, file] = RUN_FILE_PATH.exec(ctx.pathname) ?? [];
    if (worker === undefined || run === undefined || file === undefined) return false;
    yield* verifyWorker(ctx.authHeader, tokens);
    const declared = Number(header(ctx.req.headers["content-length"]));
    const stored = yield* receiveRunFile(deps, {
      workerId: yield* safeDecodePathSegment(worker, "workerId"),
      runId: yield* safeDecodePathSegment(run, "runId"),
      name: yield* safeDecodePathSegment(file, "name"),
      attempt: Number(ctx.query.get("attempt") ?? "0"),
      sha256: header(ctx.req.headers["x-artifact-sha256"]) ?? "",
      mimeType: header(ctx.req.headers["content-type"]),
      declaredBytes: Number.isFinite(declared) ? declared : undefined,
      body: ctx.req.iterator({ destroyOnReturn: false }),
    });
    sendJson(ctx.res, 201, stored);
    return true;
  }).pipe(Effect.tapError(() => Effect.sync(() => discardRest(ctx.req))));

/** GET /v1/workers/:workerId/runs/:runId/published-file?attempt=N&uri=file://..., for workers only. */
export const handlePublishedFileRead = (
  ctx: HttpCtx,
  deps: Pick<ControlPlaneDeps, "db" | "runArtifacts" | "artifactsRoot" | "r2Config">,
  tokens: ControlPlaneTokens,
): Effect.Effect<boolean, ControlPlaneError> =>
  Effect.gen(function* () {
    const [, worker, run] = PUBLISHED_FILE_PATH.exec(ctx.pathname) ?? [];
    if (ctx.method !== "GET" || worker === undefined || run === undefined) return false;
    yield* verifyWorker(ctx.authHeader, tokens);
    const source = yield* locateForWorker(deps, {
      workerId: yield* safeDecodePathSegment(worker, "workerId"),
      runId: yield* safeDecodePathSegment(run, "runId"),
      attempt: Number(ctx.query.get("attempt") ?? "0"),
      uri: ctx.query.get("uri") ?? "",
    });
    yield* sendArtifact(ctx, "application/octet-stream", source);
    return true;
  });
