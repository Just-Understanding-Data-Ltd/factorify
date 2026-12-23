/**
 * The documented endpoints: the hand-written descriptions, completed from the use-case catalog so
 * they cannot drift from it. The catalog decides which routes exist, their success status and their
 * request body; a route nobody described yet is documented from its contract alone.
 */
import { Option, Schema } from "effect";
import { type ControlPlaneCatalogEntry, controlPlaneCatalog } from "@factorify/application/control-plane/catalog";
import { DESCRIBED_ENDPOINTS, type EndpointSpec, SCHEMA_REGISTRY } from "./api-docs-catalog";

const TAGS: Readonly<Record<string, EndpointSpec["tag"]>> = {
  workers: "Workers",
  queues: "Queues",
  runs: "Runs & DAG",
  schedules: "Runs & DAG",
  approvals: "Approvals & Annotations",
  annotations: "Approvals & Annotations",
  comparisons: "Approvals & Annotations",
  providers: "Providers",
  webhooks: "Webhooks",
  benchmarks: "Benchmarks",
};

const DESCRIPTIONS: Readonly<Record<ControlPlaneCatalogEntry["auth"], string>> = {
  "worker-bearer": "Needs the worker Bearer token.",
  "tailscale-operator": "For operators: needs the operator token when the control plane has one.",
  "signed-webhook": "Verified against the trigger's HMAC signature over the exact body sent. A body counts once; to send the same one again, sign `<delivery id>.<body>`.",
};

const InputDocument = Schema.Struct({
  properties: Schema.optional(Schema.Record(Schema.String, Schema.JsonObject)),
  required: Schema.optional(Schema.Array(Schema.String)),
});
const decodeInputDocument = Schema.decodeUnknownOption(InputDocument);

/** `/v1/schedules/:scheduleId` as OpenAPI writes it. */
const openApiPath = (path: string): string => path.replaceAll(/:([A-Za-z]+)/g, "{$1}");
const routeKey = (route: { readonly method: string; readonly path: string }): string => `${route.method} ${route.path}`;
const catalogKey = (entry: ControlPlaneCatalogEntry): string =>
  routeKey({ method: entry.http.method, path: openApiPath(entry.http.path) });

/** The input fields that travel in the JSON body, so not path parameters, raw text or headers. */
const bodyOf = (entry: ControlPlaneCatalogEntry) => {
  const { properties = {}, required = [] } = Option.getOrElse(
    decodeInputDocument(Schema.toJsonSchemaDocument(entry.input).schema),
    (): typeof InputDocument.Type => ({}),
  );
  const elsewhere = new Set(
    [
      ...Array.from(entry.http.path.matchAll(/:([A-Za-z]+)/g), (match) => match[1]),
      entry.http.rawBodyField,
      entry.http.headersField,
    ].filter((name) => name !== undefined),
  );
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(properties).filter(([name]) => !elsewhere.has(name))),
    required: required.filter((name) => !elsewhere.has(name)),
  };
};

/** `benchmarks.addCase` as a component name: `BenchmarksAddCaseInput`. */
const inputName = (id: string): string =>
  `${id.replaceAll(/(?:^|[.-])([a-z])/g, (_, first: string) => first.toUpperCase())}Input`;

const sendsBody = (entry: ControlPlaneCatalogEntry): boolean => entry.http.method !== "GET" && entry.http.method !== "DELETE";

const fromContract = (entry: ControlPlaneCatalogEntry): EndpointSpec => {
  const path = openApiPath(entry.http.path);
  const body = bodyOf(entry);
  const fields = Object.keys(body.properties);
  const raw = entry.http.rawBodyField !== undefined;
  const json = sendsBody(entry) && !raw && fields.length > 0;
  const curl = [
    `curl${entry.http.method === "GET" ? "" : ` -X ${entry.http.method}`} $FACTORIFY_URL${path}`,
    ...(entry.auth === "worker-bearer" ? [`-H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN"`] : []),
    ...(json ? [`-H "Content-Type: application/json" -d @body.json`] : raw ? ["--data-binary @body.json"] : []),
  ];
  return {
    method: entry.http.method,
    path,
    tag: TAGS[entry.area] ?? "Sessions, Bandits & Admin",
    summary: entry.summary,
    description: DESCRIPTIONS[entry.auth],
    auth: entry.auth,
    ...(entry.http.successStatus !== undefined ? { successStatus: entry.http.successStatus } : {}),
    ...(json ? { requestSchemaName: inputName(entry.id), requestBodyRequired: body.required.length > 0 } : {}),
    ...(raw ? { requestContentType: "application/json" } : {}),
    ...(entry.http.method === "GET" && fields.length > 0
      ? { queryParams: fields.map((name) => ({ name, description: "Filters or pages the result." })) }
      : {}),
    curlExample: curl.join(" "),
  };
};

const entryByRoute = new Map(controlPlaneCatalog.map((entry) => [catalogKey(entry), entry]));
const described = new Set(DESCRIBED_ENDPOINTS.map(routeKey));

/** Every endpoint the control plane serves: the described ones first, then the rest of the catalog. */
export const CONTROL_PLANE_ENDPOINTS: ReadonlyArray<EndpointSpec> = [
  ...DESCRIBED_ENDPOINTS.map((endpoint) => {
    const successStatus = entryByRoute.get(routeKey(endpoint))?.http.successStatus;
    return successStatus === undefined ? endpoint : { ...endpoint, successStatus };
  }),
  ...controlPlaneCatalog.filter((entry) => !described.has(catalogKey(entry))).map(fromContract),
];

/** The JSON Schema of every request body the endpoints name, from the registry or the route's contract. */
export const requestSchemas = (): Record<string, object> => {
  const schemas = new Map<string, object>(
    Object.entries(SCHEMA_REGISTRY).map(([name, schema]) => [name, Schema.toJsonSchemaDocument(schema).schema]),
  );
  for (const endpoint of CONTROL_PLANE_ENDPOINTS) {
    const entry = entryByRoute.get(routeKey(endpoint));
    const name = endpoint.requestSchemaName;
    if (name !== undefined && entry !== undefined && !schemas.has(name)) schemas.set(name, bodyOf(entry));
  }
  return Object.fromEntries(schemas);
};
