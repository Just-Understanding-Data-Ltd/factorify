import { createServer } from "node:http";
import { Client, Connection } from "@temporalio/client";
import { resolveTenant } from "@tx-agent-kit/application";
import { run, type TraceCarrier } from "@tx-agent-kit/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { nativeConfiguration } from "./config";
import { groupShardConnections } from "./connections";
import {
  NativeDatabasePools,
  NativeDatabasePoolsLive,
  closeNativeDatabasePools,
  directUrl,
  loadDispatch,
  withNativeDatabase,
} from "./data";
import { dispatchNative } from "./dispatch";
import { handleDispatch } from "./http";
import { startListener } from "./listener";
import { ownNativeRuntime } from "./ownership";
import {
  exitAfterCleanup,
  exitBackstop,
  exitCodeOfStartup,
  nativeProcessLog,
  retryStartup,
} from "./resilience";
import { nativeSpan, nativeTelemetry } from "./telemetry";

// Reject disabled/missing setup before claiming a native process slot.
const config = await nativeConfiguration();
if (
  !process.env.NATIVE_BRIDGE_SECRET ||
  process.env.NATIVE_BRIDGE_SECRET.length < 32
)
  throw new Error("Inject NATIVE_BRIDGE_SECRET from 1Password");

const releaseOwnership = await ownNativeRuntime();
const poolScope = Effect.runSync(Scope.make());
let pools: typeof NativeDatabasePools.Service | undefined;
let telemetry: Awaited<ReturnType<typeof nativeTelemetry>> | undefined;
let connection: Connection | undefined;
let server: ReturnType<typeof createServer> | undefined;
const listeners: Awaited<ReturnType<typeof startListener>>[] = [];

const exitCode = await exitCodeOfStartup(
  async () => {
    const poolServices = await Effect.runPromise(
      Layer.buildWithScope(NativeDatabasePoolsLive, poolScope),
    );
    pools = Context.get(poolServices, NativeDatabasePools);
    telemetry = await nativeTelemetry(config.environment, "dispatcher");

    // Wait out a Temporal outage in-process instead of crash-looping at boot.
    connection = await retryStartup(
      async () => {
        connection ??= await Connection.connect(config.connection);
        await connection.workflowService.describeNamespace({
          namespace: config.namespace,
        });
        return connection;
      },
      {
        operation: "temporal.connect",
        startedAtMs: Date.now(),
        log: nativeProcessLog,
      },
    );

    if (config.environment === "local") {
      const { atomicJson } = await import("../../../scripts/worktree/context");
      const { join } = await import("node:path");
      await atomicJson(join(process.cwd(), "state/temporal-used.json"), {
        prefix: config.prefix,
        address: config.address,
        namespace: config.namespace,
      });
    }

    const client = new Client({
      connection,
      namespace: config.namespace,
      interceptors: { workflow: [telemetry.clientInterceptor] },
    });

    const deliver = async (
      message: import("@tx-agent-kit/runtime").NativeMessage,
      carrier?: TraceCarrier,
    ) => {
      const dispatch = carrier
        ? await nativeSpan("native.load", carrier, () =>
            loadDispatch(config, message, pools),
          )
        : await loadDispatch(config, message, pools);
      const producer = dispatch.event.traceContext;
      const parent =
        carrier &&
        (!producer ||
          producer.traceparent.split("-")[1] ===
            carrier.traceparent.split("-")[1])
          ? carrier
          : producer;
      await nativeSpan("native.dispatch", parent, () =>
        dispatchNative(client, config, message, dispatch),
      );
    };

    if (config.database === "postgres") {
      const groups = groupShardConnections({
        "shard-0": config.postgresUrls?.SHARD_0 ?? directUrl("SHARD_0"),
        "shard-1": config.postgresUrls?.SHARD_1 ?? directUrl("SHARD_1"),
      });
      for (const group of groups)
        listeners.push(
          await startListener({
            connectionString: group.connectionString,
            databaseId: group.databaseIds[0],
            recoverySeconds: config.recoverySeconds,
            deliver: async (message) => {
              const { placement } = await withNativeDatabase(
                (env) => run(resolveTenant(env, message.tenantId)),
                config,
                pools,
              );
              if (!group.databaseIds.includes(placement.databaseId))
                throw new Error(
                  "Event does not belong to its canonical physical shard",
                );
              await deliver({ ...message, databaseId: placement.databaseId });
            },
          }),
        );
    } else {
      const httpServer = createServer(async (request, response) => {
        try {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 2048) {
              response.writeHead(413);
              response.end();
              return;
            }
            chunks.push(chunk);
          }
          const method = request.method ?? "GET";
          const web = new Request(`http://localhost${request.url}`, {
            method,
            headers: new Headers(
              Object.entries(request.headers).flatMap(
                ([key, value]): [string, string][] =>
                  value === undefined
                    ? []
                    : [[key, Array.isArray(value) ? value.join(",") : value]],
              ),
            ),
            ...(method === "GET" || method === "HEAD"
              ? {}
              : { body: Buffer.concat(chunks) }),
          });
          const result = await handleDispatch(
            web,
            process.env.NATIVE_BRIDGE_SECRET,
            deliver,
          );
          if (config.worktreeId)
            response.setHeader("x-tx-worktree", config.worktreeId);
          response.writeHead(result.status, Object.fromEntries(result.headers));
          response.end(await result.text());
        } catch {
          response.writeHead(500);
          response.end();
        }
      });
      server = httpServer;
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(
          config.dispatcherPort ??
            Number(process.env.NATIVE_DISPATCH_PORT ?? 4311),
          process.env.NATIVE_DISPATCH_HOST ?? "127.0.0.1",
          resolve,
        );
      });
    }
    console.log(
      `Native dispatcher started (${config.database}, ${config.environment})`,
    );
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    return 0;
  },
  { log: nativeProcessLog, attributes: { process: "dispatcher" } },
);

// Exit explicitly once stopped (a failed listen or listener start included):
// every cleanup step runs, the telemetry flush is bounded, and the backstop
// forces exit 1 if closing a connection to an unreachable server hangs.
await exitAfterCleanup({
  exitCode,
  armBackstop: exitBackstop({
    exit: (code) => process.exit(code),
    log: nativeProcessLog,
  }),
  exit: (code) => process.exit(code),
  log: nativeProcessLog,
  attributes: { process: "dispatcher" },
  steps: [
    {
      name: "server.close",
      run: async () => {
        const open = server;
        if (open)
          await new Promise<void>((resolve) => open.close(() => resolve()));
      },
    },
    {
      name: "listeners.close",
      run: async () => {
        await Promise.all(listeners.map((listener) => listener.close()));
      },
    },
    {
      name: "connection.close",
      run: async () => {
        await connection?.close();
      },
    },
    {
      name: "database.close",
      run: async () => {
        await Effect.runPromise(Scope.close(poolScope, Exit.void));
        await closeNativeDatabasePools();
      },
    },
    {
      name: "telemetry.shutdown",
      run: async () => {
        await telemetry?.shutdown();
      },
      flush: true,
    },
    { name: "ownership.release", run: () => releaseOwnership() },
  ],
});
