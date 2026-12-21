import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { createServer } from "node:http";
import { failure } from "./index";
import {
  clearTelemetryCache,
  traceCarrier,
  continueTrace,
  currentTrace,
  redactTelemetry,
  resolveTelemetry,
  observe,
} from "./telemetry";
const carrier = {
  traceparent: "00-1234567890abcdef1234567890abcdef-1234567890abcdef-01",
  tracestate: "vendor=123",
};
describe("distributed context", () => {
  it("validates remote input and preserves tracestate", () => {
    expect(traceCarrier(new Headers(carrier))).toEqual(carrier);
    expect(
      traceCarrier(
        new Headers({
          traceparent: carrier.traceparent.replace(
            "1234567890abcdef1234567890abcdef",
            "0".repeat(32),
          ),
        }),
      ),
    ).toBeUndefined();
    expect(
      traceCarrier(new Headers({ traceparent: "invalid" })),
    ).toBeUndefined();
  });
  it("isolates concurrent invocations", async () => {
    const other = {
      ...carrier,
      traceparent: carrier.traceparent.replace(
        "1234567890abcdef1234567890abcdef",
        "a".repeat(32),
      ),
    };
    const results = await Promise.all(
      [carrier, other].map((parent) =>
        Effect.runPromise(
          continueTrace(currentTrace.pipe(Effect.withSpan("test")), parent),
        ),
      ),
    );
    expect(results[0]?.traceparent.split("-")[1]).toBe(
      carrier.traceparent.split("-")[1],
    );
    expect(results[1]?.traceparent.split("-")[1]).toBe("a".repeat(32));
    expect(results[0]?.tracestate).toBe("vendor=123");
  });
  it("bounds and redacts diagnostic strings", () => {
    expect(redactTelemetry("Bearer abc token=xyz password=secret")).toBe(
      "Bearer [REDACTED] token=[REDACTED] password=[REDACTED]",
    );
    expect(redactTelemetry("x".repeat(9000))).toHaveLength(4096);
  });
});
async function captureSignals(run: (endpoint: string) => Promise<void>) {
  const signals: Record<string, string[]> = {};
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    (signals[request.url ?? ""] ??= []).push(Buffer.concat(chunks).toString());
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No test port");
    await run(`http://127.0.0.1:${address.port}`);
    return Object.fromEntries(
      Object.entries(signals).map(([path, bodies]) => [
        path,
        bodies.join("\n"),
      ]),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
it("exports safe classified warning logs for expected domain failures", async () => {
  const signals = await captureSignals(async (endpoint) => {
    await Effect.runPromiseExit(
      observe(
        Effect.fail(failure("invalid", "private-input-sentinel")),
        "test.domain-failure",
        { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
      ),
    );
  });
  expect(signals["/v1/logs"]).toContain('"severityText":"Warn"');
  expect(signals["/v1/logs"]).toContain('"key":"error.code"');
  expect(signals["/v1/logs"]).toContain('"stringValue":"invalid"');
  expect(JSON.stringify(signals)).not.toContain("private-input-sentinel");
});
it("counts defects as failures and emits safe error logs", async () => {
  const signals = await captureSignals(async (endpoint) => {
    await Effect.runPromiseExit(
      observe(Effect.die("private-defect-sentinel"), "test.defect", {
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      }),
    );
  });
  expect(signals["/v1/metrics"]).toContain('"name":"application.failures"');
  expect(signals["/v1/logs"]).toContain('"severityText":"Error"');
  expect(signals["/v1/logs"]).toContain('"stringValue":"defect"');
  expect(JSON.stringify(signals)).not.toContain("private-defect-sentinel");
});
it("keeps a successful product operation successful when the collector is unavailable", async () => {
  const { observe } = await import("./telemetry");
  const started = Date.now();
  expect(
    await Effect.runPromise(
      observe(Effect.succeed(42), "test.outage", {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
      }),
    ),
  ).toBe(42);
  expect(Date.now() - started).toBeLessThan(2500);
  expect(
    await Effect.runPromise(
      observe(Effect.succeed(43), "test.invalid-config", {
        OTEL_EXPORTER_OTLP_ENDPOINT: "invalid",
      }),
    ),
  ).toBe(43);
});
it("memoizes OTLP exporter layers and metric registries per config signature", () => {
  clearTelemetryCache();
  const configA = {
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
    OTEL_SERVICE_NAME: "edge-api",
    ENVIRONMENT: "local",
  };
  const first = resolveTelemetry(configA);
  const second = resolveTelemetry({ ...configA });
  const distinct = resolveTelemetry({
    ...configA,
    OTEL_SERVICE_NAME: "edge-worker",
  });
  expect(first).toBeDefined();
  expect(second).toBe(first);
  expect(second?.layer).toBe(first?.layer);
  expect(second?.registry).toBe(first?.registry);
  expect(distinct).toBeDefined();
  expect(distinct).not.toBe(first);
  expect(distinct?.registry).not.toBe(first?.registry);

  const secretValue = "super-secret-otel-access-token";
  const httpsConfig = {
    ...configA,
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com",
  };
  const authed = resolveTelemetry({
    ...httpsConfig,
    OTEL_ACCESS_CLIENT_ID: "client-id-1",
    OTEL_ACCESS_CLIENT_SECRET: secretValue,
  });
  const rotated = resolveTelemetry({
    ...httpsConfig,
    OTEL_ACCESS_CLIENT_ID: "client-id-1",
    OTEL_ACCESS_CLIENT_SECRET: "rotated-secret-value",
  });
  expect(authed).toBeDefined();
  expect(authed?.signature).not.toContain(secretValue);
  expect(authed?.signature).toMatch(/^[0-9a-f]{16}$/);
  expect(rotated?.signature).not.toBe(authed?.signature);
});
