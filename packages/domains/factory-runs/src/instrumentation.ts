import { createHash } from "node:crypto";
import { Schema } from "effect";
import { newHexId } from "@factorify/runtime";
import {
  FactoryEventEnvelopeSchema,
  INSTRUMENTATION_SCHEMA_VERSION,
  type FactoryEventEnvelope,
  type FactoryEventPayloadValue,
  type FactoryEventSource,
  type FactoryEventType,
} from "./instrumentation-schema";

/** The W3C trace id every event and span of a run shares, so the two join up. */
export const deriveW3cTraceId = (runId: string): string =>
  createHash("sha256").update(`factorify:trace:${runId}`).digest("hex").slice(0, 32);

export const makeFactoryEventEnvelope = (input: {
  /** For an event that may be recorded again: the second one with the same id is not kept. */
  readonly eventId?: string;
  readonly eventType: FactoryEventType;
  readonly source?: FactoryEventSource;
  readonly actor: string;
  readonly runId?: string;
  readonly factoryId?: string;
  readonly queueId?: string;
  readonly stageId?: string;
  readonly workerId?: string;
  readonly sessionId?: string;
  readonly payload?: Readonly<Record<string, FactoryEventPayloadValue>>;
  readonly occurredAt?: string;
}): FactoryEventEnvelope => {
  const candidate = {
    eventId: input.eventId ?? newHexId("evt", 16),
    schemaVersion: INSTRUMENTATION_SCHEMA_VERSION,
    eventType: input.eventType,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    source: input.source ?? "control-plane",
    actor: input.actor,
    ...(input.runId ? { traceId: deriveW3cTraceId(input.runId), runId: input.runId } : {}),
    ...(input.factoryId ? { factoryId: input.factoryId } : {}),
    ...(input.queueId ? { queueId: input.queueId } : {}),
    ...(input.stageId ? { stageId: input.stageId } : {}),
    ...(input.workerId ? { workerId: input.workerId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    payload: { ...input.payload },
  };
  return Schema.decodeSync(FactoryEventEnvelopeSchema)(candidate);
};

export const buildInstrumentationJsonSchema = () =>
  Schema.decodeUnknownSync(Schema.JsonObject)(Schema.toJsonSchemaDocument(FactoryEventEnvelopeSchema).schema);
