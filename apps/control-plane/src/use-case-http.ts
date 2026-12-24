import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { Effect, Schema } from "effect";
import {
  type ControlPlaneCaller,
  type ControlPlaneDeps,
  type ControlPlaneError,
  refuse,
  type RegisteredUseCase,
  type UseCaseOutcome,
} from "@factorify/application/control-plane";
import type { HttpCtx } from "./http-ctx";
import { type ControlPlaneTokens, safeDecodePathSegment, sendJson, verifyOperator, verifyOperatorOrWorker, verifyWorker } from "./http-security";

interface CompiledRoute {
  readonly useCase: RegisteredUseCase;
  readonly pattern: RegExp;
  readonly params: ReadonlyArray<string>;
}

const compile = (useCase: RegisteredUseCase, path: string): CompiledRoute => {
  const params: Array<string> = [];
  const source = path
    .split("/")
    .map((segment) => {
      if (!segment.startsWith(":")) return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      params.push(segment.slice(1));
      return "([^/]+)";
    })
    .join("/");
  return { useCase, pattern: new RegExp(`^${source}$`), params };
};

const JsonObjectBody = Schema.fromJsonString(Schema.JsonObject);

/** A JSON body must be an object; an empty body is no fields. */
const parseBody = (useCase: RegisteredUseCase, bodyText: string): Effect.Effect<Schema.JsonObject, ControlPlaneError> =>
  bodyText.trim() === ""
    ? Effect.succeed({})
    : Schema.decodeEffect(JsonObjectBody)(bodyText).pipe(
        Effect.mapError(
          () => refuse("bad_request", `${useCase.id}: request body must be a JSON object`),
        ),
      );

/** Query parameters as input fields; a repeated parameter keeps its first value, as `URLSearchParams.get` does. */
const queryFields = (query: URLSearchParams): Record<string, string> => {
  const fields = new Map<string, string>();
  for (const [name, value] of query) if (!fields.has(name)) fields.set(name, value);
  return Object.fromEntries(fields);
};

/** Who is calling, for use cases whose rules depend on it (see `CallerSchema`). */
const identifyCaller = (authHeader: string | undefined, tokens: ControlPlaneTokens): Effect.Effect<ControlPlaneCaller, ControlPlaneError> =>
  verifyWorker(authHeader, tokens).pipe(
    Effect.as<ControlPlaneCaller>(authHeader ? "worker" : "operator"),
    Effect.catchIf((err) => err.code === "unauthorized", () => Effect.succeed<ControlPlaneCaller>("operator")),
  );

/** Request headers by lower-cased name, the first value of a repeated one. */
const headerRecord = (headers: IncomingHttpHeaders): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) out[name.toLowerCase()] = first;
  }
  return out;
};

/** Whether the caller is gone. Node reads that only after the request, so it is given one full turn of its loop to do so. */
const hasHungUp = (req: IncomingMessage): Effect.Effect<boolean> =>
  Effect.callback((resume) => {
    setImmediate(() => setImmediate(() => resume(Effect.succeed(!req.socket.writable))));
  });

/** Refuse a caller the use case is not for, by the token its auth asks for. */
const authorize = (
  useCase: RegisteredUseCase,
  tokens: ControlPlaneTokens,
  authHeader: string | undefined,
): Effect.Effect<void, ControlPlaneError> => {
  if (useCase.auth === "worker-bearer") return verifyWorker(authHeader, tokens);
  if (useCase.auth === "signed-webhook" || useCase.alsoFor === "anyone") return Effect.void;
  return useCase.alsoFor === "workers" ? verifyOperatorOrWorker(authHeader, tokens) : verifyOperator(authHeader, tokens);
};

/**
 * Run a use case for one caller, as every transport must: check the token its auth asks
 * for, then read its input, identify the caller and run it. `caller` is set last, so no request
 * field can claim to be a worker.
 */
export const invokeUseCase = (
  useCase: RegisteredUseCase,
  deps: ControlPlaneDeps,
  tokens: ControlPlaneTokens,
  authHeader: string | undefined,
  readInput: Effect.Effect<object, ControlPlaneError>,
): Effect.Effect<UseCaseOutcome, ControlPlaneError> =>
  Effect.gen(function* () {
    yield* authorize(useCase, tokens, authHeader);
    const input = yield* readInput;
    const caller = yield* identifyCaller(authHeader, tokens);
    return yield* useCase.execute(deps, { ...input, caller });
  });

/**
 * The HTTP surface of the control-plane use cases. It only adapts transport: match the route,
 * check who is calling, gather query parameters, the body (parsed as a JSON object, or as raw text
 * and headers where the use case asks for them) and path parameters into its input, and write its
 * result as JSON with the status the use case picks. Later sources win over earlier ones: query,
 * body, raw body, headers, path parameters, then the transport's `caller`.
 */
export const makeUseCaseRouter = (
  useCases: ReadonlyArray<RegisteredUseCase>,
  deps: ControlPlaneDeps,
  tokens: ControlPlaneTokens,
) => {
  const routes = useCases.flatMap((useCase) => [useCase.http.path, useCase.http.alsoAt].flatMap((path) => (path === undefined ? [] : [compile(useCase, path)])));
  return (ctx: HttpCtx): Effect.Effect<boolean, ControlPlaneError> =>
    Effect.gen(function* () {
      for (const route of routes) {
        if (route.useCase.http.method !== ctx.method) continue;
        const match = route.pattern.exec(ctx.pathname);
        if (!match) continue;
        const { rawBodyField, headersField, onlyWhileConnected } = route.useCase.http;
        if (onlyWhileConnected && (yield* hasHungUp(ctx.req))) return true;
        const readInput = Effect.gen(function* () {
          const pathParams: Record<string, string> = {};
          for (const [index, name] of route.params.entries()) {
            pathParams[name] = yield* safeDecodePathSegment(match[index + 1] ?? "", name);
          }
          const body =
            rawBodyField !== undefined || ctx.method === "GET" || ctx.method === "DELETE"
              ? {}
              : yield* parseBody(route.useCase, ctx.bodyText);
          return {
            ...queryFields(ctx.query),
            ...body,
            ...(rawBodyField === undefined ? {} : { [rawBodyField]: ctx.bodyText }),
            ...(headersField === undefined ? {} : { [headersField]: headerRecord(ctx.req.headers) }),
            ...pathParams,
          };
        });
        const outcome = yield* invokeUseCase(route.useCase, deps, tokens, ctx.authHeader, readInput);
        sendJson(ctx.res, outcome.httpStatus, outcome.output);
        return true;
      }
      return false;
    });
};
