import { describe, expect, it } from "vitest";
import { buildInstrumentationJsonSchema, makeFactoryEventEnvelope } from "./instrumentation";
import { INSTRUMENTATION_SCHEMA_VERSION } from "./instrumentation-schema";

describe("Standardized Factorify Instrumentation Schema", () => {
  it("constructs schema-validated run_created envelopes with deterministic W3C traceId", () => {
    const evt = makeFactoryEventEnvelope({
      eventType: "run_created",
      actor: "operator",
      runId: "run_test_123",
      factoryId: "example-editorial",
      queueId: "default",
      stageId: "intake",
      payload: { armId: "baseline", priority: "normal" },
    });

    expect(evt.schemaVersion).toBe(INSTRUMENTATION_SCHEMA_VERSION);
    expect(evt.eventType).toBe("run_created");
    expect(evt.eventId.startsWith("evt_")).toBe(true);
    expect(evt.traceId).toHaveLength(32);
    expect(evt.payload.armId).toBe("baseline");
  });

  it("exports Draft 2020-12 JSON Schema for OpenAPI & docs auto-sync", () => {
    const schema = buildInstrumentationJsonSchema();
    expect(JSON.stringify(schema)).toContain("run_created");
    expect(JSON.stringify(schema)).toContain("schemaVersion");
  });
});
