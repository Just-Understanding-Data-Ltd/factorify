import { safeOtlpSerialization } from "./telemetry-serialization";
import { reportTelemetryExport } from "./telemetry-diagnostics";
import { isLocalhostUrl } from "./url";
import { scopeHash } from "@tx-agent-kit/query";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Logger,
  Metric,
  Option,
  Tracer,
} from "effect";
import { OtlpLogger, OtlpMetrics, OtlpTracer } from "effect/observability";
import { FetchHttpClient, HttpClient } from "effect/http";

export interface TraceCarrier {
  traceparent: string;
  tracestate?: string;
}

export interface TelemetryConfig {
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_ACCESS_CLIENT_ID?: string;
  OTEL_ACCESS_CLIENT_SECRET?: string;
  OTEL_SERVICE_NAME?: string;
  OTEL_SERVICE_VERSION?: string;
  ENVIRONMENT?: string;
}

export const TraceState = Context.Reference<string>(
  "@tx-agent-kit/TraceState",
  { defaultValue: () => "" },
);

/** Reject malformed/unbounded remote context before constructing an external span. */
export function traceCarrier(
  headers: Pick<Headers, "get">,
): TraceCarrier | undefined {
  const value = headers.get("traceparent");
  if (
    !value ||
    !/^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-0[01]$/.test(value)
  )
    return undefined;
  const state = headers.get("tracestate");
  return {
    traceparent: value,
    ...(state && state.length <= 512 && /^[\x20-\x7e]+$/.test(state)
      ? { tracestate: state }
      : {}),
  };
}

export const currentTrace = Effect.gen(function* () {
  const span = yield* Effect.currentSpan.pipe(Effect.option);
  if (Option.isNone(span)) return null;
  const tracestate = yield* TraceState;
  return {
    traceparent: `00-${span.value.traceId}-${span.value.spanId}-${span.value.sampled ? "01" : "00"}`,
    ...(tracestate ? { tracestate } : {}),
  };
});

export function continueTrace<A, E, R>(
  program: Effect.Effect<A, E, R>,
  carrier?: TraceCarrier | null,
) {
  if (!carrier) return program;
  const [, traceId, spanId, flags] = carrier.traceparent.split("-");
  const valid = traceCarrier(new Headers({ ...carrier }));
  return valid
    ? program.pipe(
        Effect.withParentSpan(
          Tracer.externalSpan({ traceId, spanId, sampled: flags === "01" }),
        ),
        Effect.provideService(TraceState, valid.tracestate ?? ""),
      )
    : program;
}

let instanceId: string | undefined;

const invocations = Metric.counter("application.invocations", {
  incremental: true,
});
const failures = Metric.counter("application.failures", { incremental: true });
const duration = Metric.histogram("application.duration", {
  boundaries: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, 30000],
});

/** Export a bounded category, never an exception message or a user-controlled tag. */
export function failureCategory<E>(cause: Cause.Cause<E>) {
  if (Cause.hasInterruptsOnly(cause)) return "interrupted";
  if (Cause.hasDies(cause)) return "defect";
  const error = Cause.findErrorOption(cause);
  const code =
    Option.isSome(error) &&
    typeof error.value === "object" &&
    error.value !== null &&
    "code" in error.value
      ? error.value.code
      : undefined;
  switch (code) {
    case "invalid":
    case "unauthorized":
    case "forbidden":
    case "not_found":
    case "conflict":
    case "unavailable":
      return code;
    default:
      return "failure";
  }
}

export interface CachedTelemetry {
  readonly signature: string;
  readonly layer: Layer.Layer<never>;
  readonly registry: typeof Metric.MetricRegistry.Service;
}

const MAX_TELEMETRY_CACHE_ENTRIES = 32;
const telemetryCache = new Map<string, CachedTelemetry>();

const telemetryHttpClientLayer = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, (client) =>
    HttpClient.transformResponse(client, (response) =>
      response.pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            if (response.status < 400) return;
            const path = new URL(response.request.url).pathname;
            const signal = path.endsWith("/v1/traces")
              ? "traces"
              : path.endsWith("/v1/metrics")
                ? "metrics"
                : "logs";
            const reason =
              response.status === 401 || response.status === 403
                ? "unauthorized"
                : response.status === 429
                  ? "rate_limited"
                  : response.status >= 500
                    ? "unavailable"
                    : "rejected";
            reportTelemetryExport(signal, reason);
          }),
        ),
        Effect.tapError(() =>
          Effect.sync(() => reportTelemetryExport("transport", "network")),
        ),
      ),
    ),
  ),
).pipe(Layer.provide(FetchHttpClient.layer));

export function resolveAllowedOtlpUrl(
  config: TelemetryConfig,
): URL | undefined {
  const raw = config.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!raw) return undefined;
  let endpoint: URL;
  try {
    endpoint = new URL(raw);
  } catch {
    return undefined;
  }
  if (endpoint.protocol === "https:") return endpoint;
  if (endpoint.protocol === "http:" && isLocalhostUrl(endpoint)) {
    return endpoint;
  }
  return undefined;
}

export function resolveOtlpHeaders(
  endpoint: URL,
  config: TelemetryConfig,
): Record<string, string> {
  if (
    endpoint.protocol === "https:" &&
    config.OTEL_ACCESS_CLIENT_ID &&
    config.OTEL_ACCESS_CLIENT_SECRET
  ) {
    return {
      "CF-Access-Client-Id": config.OTEL_ACCESS_CLIENT_ID,
      "CF-Access-Client-Secret": config.OTEL_ACCESS_CLIENT_SECRET,
    };
  }
  return {};
}

/** Resolve and memoize OTLP exporter layers and MetricRegistry per config signature. */
export function resolveTelemetry(
  config: TelemetryConfig,
): CachedTelemetry | undefined {
  const endpoint = resolveAllowedOtlpUrl(config);
  if (!endpoint) return undefined;

  const baseUrl = endpoint.toString().replace(/\/$/, "");
  const serviceName = config.OTEL_SERVICE_NAME ?? "tx-agent-kit";
  const serviceVersion = config.OTEL_SERVICE_VERSION ?? "development";
  const environment = config.ENVIRONMENT ?? "local";
  const headers = resolveOtlpHeaders(endpoint, config);
  const clientId = headers["CF-Access-Client-Id"] ?? "";
  const clientSecret = headers["CF-Access-Client-Secret"] ?? "";

  const signature = scopeHash([
    baseUrl,
    serviceName,
    serviceVersion,
    environment,
    clientId,
    clientSecret,
  ]);
  const existing = telemetryCache.get(signature);
  if (existing) return existing;

  const shared = {
    resource: {
      serviceName,
      serviceVersion,
      attributes: {
        "deployment.environment.name": environment,
        "service.instance.id": (instanceId ??= crypto.randomUUID()),
      },
    },
    headers,
    exportInterval: "1 hour" as const,
    shutdownTimeout: "500 millis" as const,
    maxBatchSize: 128,
  };

  const safeLogger = OtlpLogger.make({
    ...shared,
    url: `${baseUrl}/v1/logs`,
  }).pipe(
    Effect.map((logger) =>
      Logger.make((options) =>
        logger.log({
          ...options,
          cause: Cause.empty,
          message: Array.isArray(options.message)
            ? options.message
                .filter((value): value is string => typeof value === "string")
                .map(redactTelemetry)
            : typeof options.message === "string"
              ? redactTelemetry(options.message)
              : "Structured diagnostic omitted",
        }),
      ),
    ),
  );

  const signals = Layer.mergeAll(
    OtlpMetrics.layer({
      ...shared,
      url: `${baseUrl}/v1/metrics`,
      temporality: "cumulative",
    }),
    OtlpTracer.layer({ ...shared, url: `${baseUrl}/v1/traces` }),
  );

  const layer = Logger.layer([safeLogger], {
    mergeWithExisting: false,
  }).pipe(
    Layer.provideMerge(signals),
    Layer.provide(safeOtlpSerialization),
    Layer.provide(telemetryHttpClientLayer),
  );

  if (telemetryCache.size >= MAX_TELEMETRY_CACHE_ENTRIES) {
    const oldestKey = telemetryCache.keys().next().value;
    if (oldestKey !== undefined) telemetryCache.delete(oldestKey);
  }

  const entry: CachedTelemetry = {
    signature,
    layer,
    registry: new Map(),
  };
  telemetryCache.set(signature, entry);
  return entry;
}

/** Clear cached telemetry layers and registries (primarily for isolated tests). */
export function clearTelemetryCache(): void {
  telemetryCache.clear();
}

/** An allowlist keeps tenant IDs, URLs, inputs and provider payloads out of metric labels. */
export function observe<A, E, R>(
  program: Effect.Effect<A, E, R>,
  name: string,
  config: TelemetryConfig,
  carrier?: TraceCarrier | null,
) {
  const instrumented = Effect.gen(function* () {
    const started = Date.now();
    yield* Metric.update(
      Metric.withAttributes(invocations, { operation: name }),
      1,
    );
    yield* Effect.logInfo("Operation started");
    return yield* program.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const outcome = Exit.isSuccess(exit)
            ? "success"
            : failureCategory(exit.cause);
          if (outcome !== "success" && outcome !== "interrupted")
            yield* Metric.update(
              Metric.withAttributes(failures, {
                operation: name,
                "error.code": outcome,
              }),
              1,
            );
          yield* Effect.annotateCurrentSpan({
            "operation.outcome": outcome,
            ...(outcome === "success" ? {} : { "error.type": outcome }),
          });
          yield* Metric.update(
            Metric.withAttributes(duration, { operation: name }),
            Date.now() - started,
          );
          const log =
            outcome === "success"
              ? Effect.logInfo("Operation succeeded")
              : outcome === "interrupted"
                ? Effect.logInfo("Operation interrupted")
                : ["defect", "unavailable", "failure"].includes(outcome)
                  ? Effect.logError("Operation failed")
                  : Effect.logWarning("Operation rejected");
          yield* log.pipe(
            Effect.annotateLogs({
              "operation.outcome": outcome,
              ...(outcome === "success" ? {} : { "error.code": outcome }),
            }),
          );
        }),
      ),
    );
  }).pipe(
    Effect.withSpan(name, {
      kind: name === "http.request" ? "server" : "internal",
    }),
    Effect.annotateLogs({ operation: name }),
  );
  const cached = resolveTelemetry(config);
  if (!cached) return continueTrace(instrumented, carrier);
  // Cached layer and registry are reused per config signature; closing the scope flushes bounded batches.
  return Effect.scoped(
    Layer.build(cached.layer).pipe(
      Effect.flatMap((services) =>
        continueTrace(instrumented, carrier).pipe(Effect.provide(services)),
      ),
    ),
  ).pipe(Effect.provideService(Metric.MetricRegistry, cached.registry));
}

export function redactTelemetry(value: string) {
  return value
    .replace(/(bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(
      /((?:api[_-]?key|secret|password|token)\s*[:=]\s*)[^\s,}]+/gi,
      "$1[REDACTED]",
    )
    .slice(0, 4096);
}
