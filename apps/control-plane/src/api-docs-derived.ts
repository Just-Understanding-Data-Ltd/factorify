/** The documented endpoints: every use case as its contract describes it, and the transport's own. */
import { JsonSchema, Schema } from "effect";
import { type ControlPlaneCatalogEntry, controlPlaneCatalog, useCaseNotes } from "@factorify/application/control-plane/catalog";
import { RESPONSE_EXAMPLES } from "./api-docs-responses";
import { type EndpointSpec, TRANSPORT_ENDPOINTS } from "./api-docs-transport";

/** The subjects of the reference, in the order it shows them. */
const TAG_ORDER: ReadonlyArray<EndpointSpec["tag"]> = [
  "Workers",
  "Queues",
  "Runs & DAG",
  "Approvals & Annotations",
  "Instrumentation & Events",
  "Providers",
  "Webhooks",
  "Benchmarks",
  "Sessions, Bandits & Admin",
];

const TAGS: Readonly<Record<string, EndpointSpec["tag"]>> = {
  workers: "Workers",
  queues: "Queues",
  runs: "Runs & DAG",
  transcripts: "Runs & DAG",
  signals: "Runs & DAG",
  enrichments: "Runs & DAG",
  factories: "Runs & DAG",
  schedules: "Runs & DAG",
  approvals: "Approvals & Annotations",
  annotations: "Approvals & Annotations",
  comparisons: "Approvals & Annotations",
  events: "Instrumentation & Events",
  metrics: "Instrumentation & Events",
  providers: "Providers",
  webhooks: "Webhooks",
  benchmarks: "Benchmarks",
};

/** What an input's JSON Schema says of its fields. An input without fields has no `properties`. */
const decodeInputDocument = Schema.decodeUnknownSync(
  Schema.Struct({
    properties: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.StructWithRest(
          Schema.Struct({ description: Schema.optional(Schema.String), contentMediaType: Schema.optional(Schema.String) }),
          [Schema.Record(Schema.String, Schema.Json)],
        ),
      ),
    ),
    required: Schema.optional(Schema.Array(Schema.String)),
  }),
);

/** `benchmarks.addCase` as a schema's name: `BenchmarksAddCaseInput`. */
const schemaNameOf = (id: string, part: "Input" | "Output"): string =>
  `${id.replaceAll(/(?:^|[.-])([a-z])/g, (_, first: string) => first.toUpperCase())}${part}`;

const responseOf = ({ id, output }: ControlPlaneCatalogEntry): Pick<EndpointSpec, "response"> => {
  if (output === undefined) return {};
  const { dialect, schema: declared, definitions: named } = Schema.toJsonSchemaDocument(output);
  const { schemas: [schema], definitions } = JsonSchema.toMultiDocumentOpenApi3_1({ dialect, schemas: [declared], definitions: named });
  return { response: { schemaName: schemaNameOf(id, "Output"), schema, definitions } };
};

const fromContract = (entry: ControlPlaneCatalogEntry): EndpointSpec => {
  const { method, path, rawBodyField, headersField, successStatus, otherStatuses } = entry.http;
  const { properties = {}, required = [] } = decodeInputDocument(Schema.toJsonSchemaDocument(entry.input).schema);
  const elsewhere = new Set([...Array.from(path.matchAll(/:([A-Za-z]+)/g), (match) => match[1]), rawBodyField, headersField]);
  const fields = Object.entries(properties).filter(([name]) => !elsewhere.has(name));
  const requiredFields = required.filter((name) => !elsewhere.has(name));
  const inQuery = method === "GET" || method === "DELETE" || rawBodyField !== undefined;
  const requestBody =
    rawBodyField !== undefined
      ? { required: true, contentTypes: [properties[rawBodyField]?.contentMediaType ?? "application/json"], schema: { type: "string" } }
      : inQuery || fields.length === 0
        ? undefined
        : {
            required: requiredFields.length > 0,
            contentTypes: ["application/json"],
            schemaName: schemaNameOf(entry.id, "Input"),
            schema: { type: "object", properties: Object.fromEntries(fields), required: requiredFields },
          };
  const documentedPath = path.replaceAll(/:([A-Za-z]+)/g, "{$1}");
  const responseExample = RESPONSE_EXAMPLES[entry.id];
  return {
    method,
    path: documentedPath,
    tag: TAGS[entry.area] ?? "Sessions, Bandits & Admin",
    summary: entry.summary,
    description: useCaseNotes(entry),
    auth: entry.auth,
    ...(entry.alsoFor === undefined ? {} : { alsoFor: entry.alsoFor }),
    ...(successStatus === undefined ? {} : { successStatus }),
    ...(otherStatuses === undefined ? {} : { otherStatuses }),
    ...(inQuery && fields.length > 0
      ? {
          queryParams: fields.map(([name, { description = "" }]) => ({ name, description, required: requiredFields.includes(name) })),
        }
      : {}),
    ...(requestBody === undefined ? {} : { requestBody }),
    ...responseOf(entry),
    curlExample: [
      `curl${method === "GET" ? "" : ` -X ${method}`} $FACTORIFY_URL${documentedPath}`,
      ...(entry.auth === "worker-bearer" ? [`-H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN"`] : []),
      ...(requestBody === undefined ? [] : [`-H "Content-Type: ${requestBody.contentTypes[0]}" --data-binary @body`]),
    ].join(" "),
    ...(responseExample === undefined ? {} : { responseExample }),
  };
};

const endpoints = [...controlPlaneCatalog.map(fromContract), ...TRANSPORT_ENDPOINTS];

/** Every endpoint the control plane serves, by subject. */
export const CONTROL_PLANE_ENDPOINTS: ReadonlyArray<EndpointSpec> = TAG_ORDER.flatMap((tag) =>
  endpoints.filter((endpoint) => endpoint.tag === tag),
);
