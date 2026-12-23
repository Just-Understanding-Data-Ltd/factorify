/**
 * MCP tools derived from the catalog: one per use case, named after its id, described by its
 * summary and taking its input as a JSON Schema. The transport (apps/control-plane) serves them
 * and runs each call through the same path as the HTTP route.
 */
import { Effect, Option, Schema } from "effect";
import { ControlPlaneError } from "../schemas";
import { type ControlPlaneCatalogEntry, controlPlaneCatalog } from "./catalog";

export interface ControlPlaneMcpTool {
  /** The use case id with dots as underscores, e.g. `schedules_create`. */
  readonly name: string;
  readonly useCaseId: string;
  /** The HTTP route it mirrors, e.g. `POST /v1/schedules`. */
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Schema.JsonObject & { readonly type: "object" };
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

const AUTH_NOTES: Readonly<Record<ControlPlaneCatalogEntry["auth"], string>> = {
  "worker-bearer": "Needs the worker Bearer token.",
  "tailscale-operator": "For operators: needs the operator token when the control plane has one.",
  "signed-webhook": "Checks the HMAC signature in headers over rawBody.",
};

export const mcpToolName = (useCaseId: string): string => useCaseId.replaceAll(".", "_");

const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject);

/**
 * The input's JSON Schema, with its definitions under `$defs`. An input with no fields accepts any
 * object, which Effect writes as "not null"; MCP needs an object schema, so that becomes one.
 */
const inputJsonSchema = (entry: ControlPlaneCatalogEntry): ControlPlaneMcpTool["inputSchema"] => {
  const document = Schema.toJsonSchemaDocument(entry.input);
  const schema = Option.filter(decodeJsonObject(document.schema), (candidate) => candidate.type === "object");
  const definitions = Option.filter(decodeJsonObject(document.definitions), (defs) => Object.keys(defs).length > 0);
  return {
    ...Option.getOrElse(schema, () => ({})),
    ...Option.match(definitions, { onNone: () => ({}), onSome: ($defs) => ({ $defs }) }),
    type: "object",
  };
};

/** Every catalog entry as an MCP tool. Read-only, destructive and idempotent hints come from its effects. */
export const deriveControlPlaneMcpTools = (
  catalog: ReadonlyArray<ControlPlaneCatalogEntry> = controlPlaneCatalog,
): ReadonlyArray<ControlPlaneMcpTool> =>
  catalog.map((entry) => {
    const title = `${entry.http.method} ${entry.http.path}`;
    return {
      name: mcpToolName(entry.id),
      useCaseId: entry.id,
      title,
      description: `${entry.summary}${entry.effects.spends ? " Can start work that costs money." : ""} ${AUTH_NOTES[entry.auth]}`,
      inputSchema: inputJsonSchema(entry),
      annotations: {
        title,
        readOnlyHint: entry.effects.readOnly,
        destructiveHint: entry.effects.destructive,
        idempotentHint: entry.effects.idempotent,
        openWorldHint: false,
      },
    };
  });

/** Whether decoded tool arguments hold NaN or an infinity anywhere. */
const holdsNonFiniteNumber = <T>(value: T): boolean =>
  typeof value === "number"
    ? !Number.isFinite(value)
    : Array.isArray(value)
      ? value.some(holdsNonFiniteNumber)
      : typeof value === "object" && value !== null && Object.values(value).some(holdsNonFiniteNumber);

/**
 * Tool arguments in the form the use case decodes. They arrive as the JSON the tool's schema
 * describes, where an absent optional field may be null; this turns them back into the input an
 * HTTP request would carry, and the use case then checks them as it checks any request. A refusal
 * reads as the HTTP route's would. The JSON codec reads the strings "NaN", "Infinity" and
 * "-Infinity" as numbers, which no HTTP body can carry, so the result must still be plain JSON.
 */
export const decodeMcpArguments = (
  entry: ControlPlaneCatalogEntry,
  args: Schema.JsonObject,
): Effect.Effect<object, ControlPlaneError> =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(Schema.toEncoded(entry.input)))(args).pipe(
    Effect.mapError((error) => new ControlPlaneError({ code: "bad_request", message: `${entry.id}: ${error.message}` })),
    Effect.filterOrFail(
      (encoded) => !holdsNonFiniteNumber(encoded),
      () => new ControlPlaneError({ code: "bad_request", message: `${entry.id}: numbers must be finite` }),
    ),
    Effect.map((encoded) => (typeof encoded === "object" && encoded !== null ? encoded : args)),
  );
