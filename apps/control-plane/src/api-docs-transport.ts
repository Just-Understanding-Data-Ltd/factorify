/** What the reference says of an endpoint, and the endpoints no use case serves: files, streams, MCP and the reference itself. */
import { ATTACHMENT_ENDINGS } from "@factorify/application/control-plane";
import type { ControlPlaneCatalogEntry } from "@factorify/application/control-plane/catalog";

export interface EndpointSpec extends Pick<ControlPlaneCatalogEntry, "auth" | "alsoFor"> {
  readonly method: ControlPlaneCatalogEntry["http"]["method"];
  readonly path: string;
  readonly tag:
    | "Workers"
    | "Queues"
    | "Runs & DAG"
    | "Approvals & Annotations"
    | "Instrumentation & Events"
    | "Providers"
    | "Webhooks"
    | "Benchmarks"
    | "Sessions, Bandits & Admin";
  readonly summary: string;
  readonly description: string;
  readonly successStatus?: number;
  readonly otherStatuses?: ControlPlaneCatalogEntry["http"]["otherStatuses"];
  readonly queryParams?: ReadonlyArray<{ readonly name: string; readonly description: string; readonly required?: boolean }>;
  readonly requestBody?: {
    readonly required: boolean;
    readonly contentTypes: ReadonlyArray<string>;
    /** Its name among the reference's schemas. Absent for a body that is not JSON. */
    readonly schemaName?: string;
    readonly schema: object;
  };
  /** The answer of a use case, as its contract declares it. */
  readonly response?: {
    readonly schemaName: string;
    readonly schema: object;
    /** What the schema refers to by name. */
    readonly definitions: Readonly<Record<string, object>>;
  };
  readonly curlExample: string;
  /** What an endpoint answers that no contract describes. */
  readonly responseExample?: string;
}

const PART_OF_A_FILE = { 206: "The part the Range header asks for", 416: "The file has no such part" };
const FILE_ANSWER = "(the file, with Content-Range and sandbox CSP headers)";

export const TRANSPORT_ENDPOINTS: ReadonlyArray<EndpointSpec> = [
  {
    method: "PUT",
    path: "/v1/workers/{workerId}/runs/{runId}/files/{name}",
    tag: "Workers",
    summary: "Send a finished file of a run the worker holds.",
    description:
      "For workers with neither R2 nor the shared artifacts folder. The worker must hold the run's attempt, the bytes must match the x-artifact-sha256 header, and [storage] worker_upload_max_mb limits the size. Stored in R2 when the control plane has it, else under the artifacts root, and served by /v1/artifacts at once.",
    auth: "worker-bearer",
    successStatus: 201,
    otherStatuses: { 409: "The worker does not hold this attempt", 413: "The file is too large" },
    queryParams: [{ name: "attempt", description: "The attempt the worker claimed.", required: true }],
    requestBody: { required: true, contentTypes: ["application/octet-stream"], schema: {} },
    curlExample: `curl -X PUT "$FACTORIFY_URL/v1/workers/worker-01/runs/run_123/files/clip.mp4?attempt=1" -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: video/mp4" -H "x-artifact-sha256: $(shasum -a 256 clip.mp4 | cut -d' ' -f1)" --data-binary @clip.mp4`,
    responseExample: '{"uri":"file:///artifacts/run_123/attempt-1/clip.mp4","sha256":"9f86d081...","mimeType":"video/mp4","bytes":1048576}',
  },
  {
    method: "GET",
    path: "/v1/workers/{workerId}/runs/{runId}/published-file",
    tag: "Workers",
    summary: "Read a published file by the address a step was given.",
    description:
      "For the worker that holds the run's attempt. The address may name a file of any run. It still works after the file has moved from the artifacts folder to R2, and after its run was brought in from another control plane.",
    auth: "worker-bearer",
    otherStatuses: { ...PART_OF_A_FILE, 409: "The worker does not hold this attempt" },
    queryParams: [
      { name: "attempt", description: "The attempt the worker claimed.", required: true },
      { name: "uri", description: "The file:// or r2:// address of the published file.", required: true },
    ],
    curlExample: `curl -G "$FACTORIFY_URL/v1/workers/worker-01/runs/run_123/published-file" -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -d attempt=2 --data-urlencode uri=file:///artifacts/run_123/attempt-1/clip.mp4 -o clip.mp4`,
    responseExample: FILE_ANSWER,
  },
  {
    method: "GET",
    path: "/v1/artifacts/{runId}/{filename}",
    tag: "Runs & DAG",
    summary: "Read a run's file, or part of it.",
    description: "Answers GET and HEAD, from R2 or the artifacts folder.",
    auth: "tailscale-operator",
    otherStatuses: PART_OF_A_FILE,
    curlExample: 'curl -H "Range: bytes=0-1023" $FACTORIFY_URL/v1/artifacts/run_abc123/short.mp4',
    responseExample: FILE_ANSWER,
  },
  {
    method: "POST",
    path: "/v1/runs/{runId}/attachments",
    tag: "Runs & DAG",
    summary: "Attach an image or video to a run.",
    description:
      "Name it in `attachmentIds` of runs.resume to hand it to the agent. The bytes must be of the type the Content-Type header names. Stored in R2 when the control plane has it, else in the artifacts folder.",
    auth: "tailscale-operator",
    successStatus: 201,
    otherStatuses: { 413: "An image is larger than 15 MiB, or a video than 100 MiB" },
    queryParams: [{ name: "filename", description: "The file's name. By default attachment, with the ending of its type." }],
    requestBody: { required: true, contentTypes: [...ATTACHMENT_ENDINGS.keys()], schema: {} },
    curlExample: `curl -X POST "$FACTORIFY_URL/v1/runs/run_123/attachments?filename=frame.png" -H "Content-Type: image/png" --data-binary @frame.png`,
    responseExample: '{"ok":true,"attachment":{"artifactId":"art_123","mimeType":"image/png","mediaUrl":"/v1/artifacts/run_123/att_123-frame.png"}}',
  },
  {
    method: "GET",
    path: "/v1/comparisons/{comparisonId}/files/{side}/{n}",
    tag: "Approvals & Annotations",
    summary: "Read a file of one side of a comparison, or part of it.",
    description:
      "The address a comparison gives for each file: `side` is a or b, and files count from 1. Nothing in the answer, nor in a refusal, says which run it is of. Answers GET, HEAD and Range, as run files do.",
    auth: "tailscale-operator",
    otherStatuses: PART_OF_A_FILE,
    curlExample: "curl $FACTORIFY_URL/v1/comparisons/cmp_abc123/files/a/1 -o a.mp4",
    responseExample: FILE_ANSWER,
  },
  {
    method: "GET",
    path: "/v1/events",
    tag: "Instrumentation & Events",
    summary: "Follow events as they happen (SSE).",
    description: "Sends each event as the control plane records it, with a heartbeat in between.",
    auth: "tailscale-operator",
    curlExample: "curl -N $FACTORIFY_URL/v1/events",
    responseExample: 'event: connected\ndata: {"ok":true}',
  },
  {
    method: "POST",
    path: "/v1/mcp",
    tag: "Sessions, Bandits & Admin",
    summary: "The MCP endpoint, with a tool for each use case.",
    description:
      "Stateless streamable HTTP with JSON answers. Each call runs its use case with the same auth, caller and error body as its HTTP route, so worker tools need the worker Bearer token on the MCP request. When an operator token is set, a request with neither an operator's nor a worker's token gets 401, also for the list of tools.",
    auth: "tailscale-operator",
    alsoFor: "workers",
    requestBody: { required: true, contentTypes: ["application/json"], schema: { type: "object" } },
    curlExample: `curl -X POST $FACTORIFY_URL/v1/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`,
    responseExample: '{"result":{"tools":[{"name":"schedules_create","title":"POST /v1/schedules"}]},"jsonrpc":"2.0","id":1}',
  },
  {
    method: "GET",
    path: "/v1/docs",
    tag: "Sessions, Bandits & Admin",
    summary: "This API as a web page, with examples.",
    description: "Says the same as /v1/openapi.json and docs/WORKER-API.md.",
    auth: "tailscale-operator",
    curlExample: "curl $FACTORIFY_URL/v1/docs",
    responseExample: "<!doctype html><html>...</html>",
  },
  {
    method: "GET",
    path: "/v1/docs/worker-api.md",
    tag: "Sessions, Bandits & Admin",
    summary: "The overview of this API as Markdown.",
    description: "The same as docs/WORKER-API.md in the repository, for coding agents and worker authors.",
    auth: "tailscale-operator",
    curlExample: "curl $FACTORIFY_URL/v1/docs/worker-api.md",
    responseExample: "# Control plane API",
  },
  {
    method: "GET",
    path: "/v1/openapi.json",
    tag: "Sessions, Bandits & Admin",
    summary: "The OpenAPI 3.1 document.",
    description: "The same as docs/openapi.control-plane.json in the repository.",
    auth: "tailscale-operator",
    curlExample: "curl $FACTORIFY_URL/v1/openapi.json",
    responseExample: '{"openapi":"3.1.0","info":{"title":"Factorify Control Plane & Worker API","version":"1.0.0"}}',
  },
];
