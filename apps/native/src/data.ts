import {
  executeNativeMeter,
  loadNativeDispatch,
  nativeJob,
  NativeDispatchSchema,
  NativeMeterResultSchema,
  type NativeDispatch,
  type NativeMeterCommand,
  type NativeMeterResult,
} from "@tx-agent-kit/application";
import { NativeJobSchema } from "@tx-agent-kit/application/api";
import {
  assertLocalEndpoint,
  nativeEventId,
  observe,
  openDatabaseBindings,
  run,
  traceCarrier,
  type DatabaseEnv,
  type JsonObject,
  type NativeMessage,
} from "@tx-agent-kit/runtime";
import { Context, Effect, Layer, Schema } from "effect";
import type { NativeConfig } from "./config";
import { nativeTraceHeaders } from "./telemetry";

export type NativeDatabaseUrls = Readonly<
  Record<"CONTROL_DB" | "SHARD_0" | "SHARD_1", string>
>;

interface DatabaseHandle<Env> {
  readonly env: Env;
  readonly dispose: () => Promise<void>;
}

export interface NativeDatabasePoolRegistry<Env = DatabaseEnv> {
  readonly get: (urls: NativeDatabaseUrls) => Env;
  readonly size: () => number;
  readonly closeAll: () => Effect.Effect<void>;
}

const poolKey = (urls: NativeDatabaseUrls): string =>
  `${urls.CONTROL_DB}\0${urls.SHARD_0}\0${urls.SHARD_1}`;

export const createNativeDatabasePoolRegistry = <Env>(
  open: (urls: NativeDatabaseUrls) => DatabaseHandle<Env>,
): NativeDatabasePoolRegistry<Env> => {
  const cache = new Map<string, DatabaseHandle<Env>>();
  return {
    get: (urls) => {
      const key = poolKey(urls);
      let handle = cache.get(key);
      if (!handle) {
        handle = open(urls);
        cache.set(key, handle);
      }
      return handle.env;
    },
    size: () => cache.size,
    closeAll: () =>
      Effect.promise(async () => {
        const handles = [...cache.values()];
        cache.clear();
        await Promise.all(handles.map((handle) => handle.dispose()));
      }),
  };
};

export class NativeDatabasePools extends Context.Service<
  NativeDatabasePools,
  NativeDatabasePoolRegistry
>()("@tx-agent-kit/native/data/NativeDatabasePools") {}

/** A pool registry that closes every pool it opened when its Scope is released. */
export const scopedNativeDatabasePools = <Env>(
  open: (urls: NativeDatabaseUrls) => DatabaseHandle<Env>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => createNativeDatabasePoolRegistry(open)),
    (registry) => registry.closeAll(),
  );

/** Scoped Effect Layer holding process-lifetime Postgres pools, closed cleanly on Scope release. */
export const NativeDatabasePoolsLive = Layer.effect(
  NativeDatabasePools,
  scopedNativeDatabasePools(openDatabaseBindings),
);

const processPools = createNativeDatabasePoolRegistry(openDatabaseBindings);

export const closeNativeDatabasePools = (): Promise<void> =>
  Effect.runPromise(processPools.closeAll());

export function resolveNativeDatabaseUrls(
  config?: Pick<NativeConfig, "postgresUrls">,
): NativeDatabaseUrls {
  return {
    CONTROL_DB: config?.postgresUrls?.CONTROL_DB ?? directUrl("CONTROL_DB"),
    SHARD_0: config?.postgresUrls?.SHARD_0 ?? directUrl("SHARD_0"),
    SHARD_1: config?.postgresUrls?.SHARD_1 ?? directUrl("SHARD_1"),
  };
}

/** The bridge's acknowledgement for actions that return no record. */
export const NativeAck = Schema.Struct({ ok: Schema.Literal(true) });

export async function nativeApi<A>(
  response: Schema.Decoder<A>,
  config: Pick<NativeConfig, "apiUrl" | "worktreeId">,
  action: string,
  message: NativeMessage,
  extra: JsonObject = {},
): Promise<A> {
  if (config.worktreeId)
    await assertLocalEndpoint(config.apiUrl, config.worktreeId);
  const secret = process.env.NATIVE_BRIDGE_SECRET;
  if (!secret || secret.length < 32)
    throw new Error("Inject a NATIVE_BRIDGE_SECRET of at least 32 characters");
  const reply = await fetch(
    new URL(`/api/internal/native/${action}`, config.apiUrl),
    {
      method: "POST",
      headers: {
        ...nativeTraceHeaders(),
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...message, ...extra }),
      signal: AbortSignal.timeout(20000),
    },
  );
  if (!reply.ok)
    throw new Error(`Native API ${action} failed (${reply.status})`);
  return Schema.decodeUnknownPromise(Schema.fromJsonString(response))(
    await reply.text(),
  );
}

/**
 * Reuse process-scoped Postgres pools keyed by connection URL/schema instead of
 * opening and closing new pg.Pools on every activity or metered action call.
 * Call closeNativeDatabasePools() during process shutdown.
 */
export async function withNativeDatabase<A>(
  action: (env: DatabaseEnv) => Promise<A>,
  config?: Pick<NativeConfig, "postgresUrls">,
  pools: NativeDatabasePoolRegistry = processPools,
): Promise<A> {
  const env = pools.get(resolveNativeDatabaseUrls(config));
  return action(env);
}

export function directUrl(binding: string) {
  const value =
    process.env[`POSTGRES_${binding}_URL`] ??
    process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`];
  if (!value || !/^postgres(?:ql)?:\/\//.test(value))
    throw new Error(
      `Inject direct POSTGRES_${binding}_URL (never a Hyperdrive or transaction-pool URL)`,
    );
  return value;
}

export const loadDispatch = (
  config: NativeConfig,
  message: NativeMessage,
  pools: NativeDatabasePoolRegistry = processPools,
): Promise<NativeDispatch> =>
  config.database === "postgres"
    ? withNativeDatabase(
        (env) =>
          run(
            observe(
              loadNativeDispatch(env, message),
              "native.load",
              process.env,
              traceCarrier(new Headers(nativeTraceHeaders())),
            ),
          ),
        config,
        pools,
      )
    : nativeApi(NativeDispatchSchema, config, "load", message);

export async function completeJob(
  config: NativeConfig,
  message: NativeMessage,
  status: "succeeded" | "failed",
  result: JsonObject,
) {
  if (config.database === "d1")
    return nativeApi(NativeJobSchema, config, "complete", message, { status, result });
  const job = await withNativeDatabase(async (env) => {
    const dispatch = await run(
      observe(
        loadNativeDispatch(env, message),
        "native.load",
        process.env,
        traceCarrier(new Headers(nativeTraceHeaders())),
      ),
    );
    if (dispatch.event.type !== "native.requested")
      throw new Error("Invalid completion reference");
    return run(
      nativeJob(env, message.tenantId, (s) =>
        s.complete(dispatch.job.id, status, result),
      ).pipe((program) =>
        observe(
          program,
          "native.complete",
          process.env,
          traceCarrier(new Headers(nativeTraceHeaders())),
        ),
      ),
    );
  }, config);
  // The durable native.completed event lets the dispatcher retry this wakeup after a process crash.
  try {
    await nativeApi(NativeAck, config, "wake", {
      ...message,
      eventId: nativeEventId("completed", message.tenantId, job.id),
    });
  } catch {
    /* dispatcher owns durable wake recovery */
  }
  return job;
}

export const meterJob = (
  config: NativeConfig,
  message: NativeMessage,
  command: typeof NativeMeterCommand.Type,
): Promise<NativeMeterResult> =>
  config.database === "postgres"
    ? withNativeDatabase(
        (env) =>
          run(
            observe(
              executeNativeMeter(env, message, command),
              "native.meter",
              process.env,
              traceCarrier(new Headers(nativeTraceHeaders())),
            ),
          ),
        config,
      )
    : nativeApi(NativeMeterResultSchema, config, "meter", message, command);
