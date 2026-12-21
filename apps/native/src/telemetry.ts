import { project } from "../../../project.config";
import { safeTraceExporter } from "./trace-exporter";
import { readObservability } from "../../../scripts/setup-observability";
import type { Environment } from "../../../scripts/setup-lib";
import { context, propagation, trace } from "@opentelemetry/api";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { Resource } from "@opentelemetry/resources";
import { OpenTelemetryPlugin } from "@temporalio/interceptors-opentelemetry";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OpenTelemetryWorkflowClientInterceptor } from "@temporalio/interceptors-opentelemetry/lib/client";
import {
  observedCallback,
  resolveAllowedOtlpUrl,
  resolveOtlpHeaders,
  traceCarrier,
  type TraceCarrier,
} from "@tx-agent-kit/runtime";
/** Node's AsyncLocalStorage context manager isolates concurrent activities and dispatches. */
export async function nativeTelemetry(
  environment: Environment = "local",
  component: "dispatcher" | "rendering" | "agent-runtime" = "dispatcher",
) {
  const saved = (await readObservability(process.cwd())).environments[
    environment
  ];
  if (
    saved?.mode === "gcp" &&
    saved.endpoint &&
    !process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  )
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = saved.endpoint;
  const otlpConfig = {
    ...(process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      ? { OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT }
      : {}),
    ...(process.env.OTEL_ACCESS_CLIENT_ID
      ? { OTEL_ACCESS_CLIENT_ID: process.env.OTEL_ACCESS_CLIENT_ID }
      : {}),
    ...(process.env.OTEL_ACCESS_CLIENT_SECRET
      ? { OTEL_ACCESS_CLIENT_SECRET: process.env.OTEL_ACCESS_CLIENT_SECRET }
      : {}),
  };
  const endpoint = resolveAllowedOtlpUrl(otlpConfig);
  process.env.ENVIRONMENT ??= environment;
  process.env.OTEL_SERVICE_NAME ??= `${project.slug}-${environment}-${component}`;
  const resource = new Resource({
    "service.name": process.env.OTEL_SERVICE_NAME,
    "service.version": process.env.OTEL_SERVICE_VERSION ?? "development",
    "service.instance.id": crypto.randomUUID(),
    "deployment.environment.name": process.env.ENVIRONMENT,
  });
  const processor = endpoint
    ? new BatchSpanProcessor(
        safeTraceExporter(
          new OTLPTraceExporter({
            url: `${endpoint.toString().replace(/\/$/, "")}/v1/traces`,
            headers: resolveOtlpHeaders(endpoint, otlpConfig),
            timeoutMillis: 1000,
          }),
        ),
        {
          maxQueueSize: 1024,
          maxExportBatchSize: 128,
          scheduledDelayMillis: 1000,
          exportTimeoutMillis: 1000,
        },
      )
    : undefined;
  const sdk = processor
    ? new NodeSDK({ resource, spanProcessors: [processor] })
    : undefined;
  sdk?.start();
  return {
    plugins: processor
      ? [new OpenTelemetryPlugin({ resource, spanProcessor: processor })]
      : [],
    clientInterceptor: new OpenTelemetryWorkflowClientInterceptor(),
    shutdown: () => sdk?.shutdown() ?? Promise.resolve(),
  };
}
export function nativeSpan<A>(
  name: string,
  carrier: TraceCarrier | null | undefined,
  action: () => Promise<A>,
): Promise<A> {
  const parent = carrier
    ? propagation.extract(context.active(), carrier)
    : context.active();
  return context.with(parent, () =>
    trace.getTracer("tx-native").startActiveSpan(name, async (span) => {
      try {
        return await action();
      } catch (error) {
        span.setStatus({ code: 2 });
        throw error;
      } finally {
        span.end();
      }
    }),
  );
}
export function nativeTraceHeaders(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}
export function nativeActivityOutcome(
  outcome: "succeeded" | "awaiting_approval" | "failed",
) {
  trace.getActiveSpan()?.setAttribute("temporal.activity.outcome", outcome);
}

/** Activity boundary: the same correlated logs and metrics as Cloudflare operations. */
export function observeNative<A>(name: string, action: () => Promise<A>) {
  const {
    OTEL_EXPORTER_OTLP_ENDPOINT,
    OTEL_ACCESS_CLIENT_ID,
    OTEL_ACCESS_CLIENT_SECRET,
    OTEL_SERVICE_NAME,
    OTEL_SERVICE_VERSION,
    ENVIRONMENT,
  } = process.env;
  return observedCallback(
    name,
    {
      ...(OTEL_EXPORTER_OTLP_ENDPOINT !== undefined
        ? { OTEL_EXPORTER_OTLP_ENDPOINT }
        : {}),
      ...(OTEL_ACCESS_CLIENT_ID !== undefined ? { OTEL_ACCESS_CLIENT_ID } : {}),
      ...(OTEL_ACCESS_CLIENT_SECRET !== undefined
        ? { OTEL_ACCESS_CLIENT_SECRET }
        : {}),
      ...(OTEL_SERVICE_NAME !== undefined ? { OTEL_SERVICE_NAME } : {}),
      ...(OTEL_SERVICE_VERSION !== undefined ? { OTEL_SERVICE_VERSION } : {}),
      ...(ENVIRONMENT !== undefined ? { ENVIRONMENT } : {}),
    },
    traceCarrier(new Headers(nativeTraceHeaders())),
    action,
  );
}

/** Approval is a later invocation, linked to the resumed activity without replacing its job parent. */
export function linkNativeSpan(carrier?: TraceCarrier) {
  if (!carrier) return;
  const valid = traceCarrier(new Headers({ ...carrier }));
  if (!valid) return;
  const [, traceId, spanId, flags] = valid.traceparent.split("-");
  const span = trace.getActiveSpan();
  span?.addLink({
    context: {
      traceId,
      spanId,
      traceFlags: flags === "01" ? 1 : 0,
      isRemote: true,
    },
  });
  span?.setAttributes({
    "temporal.approval.trace_id": traceId,
    "temporal.approval.span_id": spanId,
  });
}
