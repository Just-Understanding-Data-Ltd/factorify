# Factorify Worker & Control Plane API Reference

> **Auto-synced from code:** Generated directly from `packages/application/src/control-plane/schemas.ts` and `packages/domains/factory-runs/src/instrumentation-schema.ts` via Effect `Schema.toJsonSchemaDocument`. Run `pnpm docs:sync` after any schema or endpoint change.

## Worker Lifecycle & Reliability Protocol

```text
Boot -> POST /v1/workers/register (exponential backoff) + emit worker_booted
     -> Loop every 15s: POST /v1/workers/{id}/heartbeat (re-register ONLY on HTTP 404)
     -> Reserve slot BEFORE POST /v1/workers/{id}/claim (SQLite BEGIN IMMEDIATE)
     -> Every 30s while running: POST /v1/workers/{id}/renew-lease (+90s TTL; abort job if renewed=false; stop and complete if cancelRequested=true)
     -> Finish: retry POST /v1/workers/{id}/complete (lease-fenced 409; stops on 404/409) BEFORE cleaning scratch
     -> SIGTERM/SIGINT: drain -> await inFlight===0 -> deregister
```

## Security & Error Contract

- **Worker endpoints** require constant-time verified `Authorization: Bearer <FACTORIFY_WORKER_TOKEN>` (returns `401` on mismatch).
- **Operator endpoints**, the workbench, the live event stream and media ask for `FACTORIFY_OPERATOR_TOKEN` when it is set (otherwise `401`): send `Authorization: Bearer <token>`, or sign in from a browser with any user name and the token as the password. It is required when `FACTORIFY_BIND_HOST` is not loopback (the default is `127.0.0.1`) or `FACTORIFY_ALLOWED_HOSTS` is set. Workers may also call the run hierarchy, event ingest and drain routes with their own token. Cross-site browser requests that change state are refused.
- **Host check**: bound to loopback, the control plane only answers requests addressed to a loopback name (`127.0.0.1`, `localhost`, `[::1]`) or one listed in `FACTORIFY_ALLOWED_HOSTS` (comma-separated); any other Host gets 421, which blocks DNS rebinding.
- **Error payload shape:** `{"error": "...", "code": "bad_request | unauthorized | not_found | conflict | db_error | external_error"}`.

## Calling the Control Plane from the CLI and over MCP

Every use-case route below is described once, in the browser-safe catalog at `@tx-agent-kit/application/control-plane/catalog` (id, summary, auth, method, path and input schema). The typed client, the CLI and the MCP endpoint are all derived from it, so a new use case reaches all three without further code.

- **`factorify cp list`** prints every use case as `id  METHOD path  summary` (`--json` for the full catalog). **`factorify cp <use-case-id> [--field value ...] [--json '{...}']`** calls one: `--json` gives the base input and each `--field` sets one field as text. The input is checked against the use case's schema before anything is sent; a refusal prints the same `{"error", "code":"bad_request"}` body the server would. `FACTORIFY_WORKER_TOKEN` is sent as the Bearer token when set. Example: `factorify cp schedules.get --scheduleId sch_123`.
- **`POST /v1/mcp`** is a stateless MCP endpoint (streamable HTTP, JSON responses). It lists one tool per use case, named after its id with dots as underscores (`schedules.get` becomes `schedules_get`), with the input as JSON Schema and read-only, destructive and idempotent hints. A tool call runs the use case through the same path as its HTTP route: worker tools need the same `Authorization: Bearer` header on the MCP request, the cross-site and Host checks apply, and a failure returns the route's `{"error", "code"}` body as an error result, with the HTTP status in `_meta.httpStatus`. Register it with an MCP client as an HTTP server at `$FACTORIFY_URL/v1/mcp`.

## Endpoints

### `GET /health`

**Control plane liveness, online worker count, and SSE subscriber count** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Returns live service readiness and active worker/queue/SSE counts.


```bash
curl $FACTORIFY_URL/health
```

Response (200): `{"ok":true,"service":"factorify-control-plane","onlineWorkers":1,"queues":3,"sseSubscribers":1}`

### `GET /v1/workers`

**List all registered compute workers and latest AIMD telemetry** (Workers, auth: `tailscale-operator`)

Includes status, capabilities, cwnd, RAM/swap/disk free, and last heartbeat timestamp. load is what the worker last said of its worker queues, processor and GPU, in the shape of the heartbeat's load, and null when it has said nothing since it started. Shares are from 0 to 1.


```bash
curl $FACTORIFY_URL/v1/workers
```

Response (200): `{"workers":[{"worker_id":"worker-01","status":"online","cwnd":3,"load":{"queues":[{"name":"film","resource":"gpu","limit":1,"slots":2,"running":1,"waiting":2}],"cpuBusy":0.31,"gpuBusy":0.84,"gpuMemoryFull":0.62,"gpuMemoryTotalGb":24}}]}`

### `POST /v1/workers/register`

**Register or refresh an outbound worker node** (Workers, auth: `worker-bearer`)

Idempotently registers a compute worker (GPU, Remotion render-host, or OAuth agent-bridge). Call on boot and only when a heartbeat returns HTTP 404. A worker that carries out typed workflows lists them in workflows, each as name@version; it is only offered runs of those.

- **Request Schema:** `WorkerRegisterInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/register -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d '{"workerId":"worker-01","hostSlug":"compute-node","name":"Compute Node","capabilities":["gpu:heavy","render"],"maxConcurrency":3,"version":"1.0.0"}'
```

Response (200): `{"ok":true,"workerId":"worker-01"}`

### `POST /v1/workers/{workerId}/heartbeat`

**Report live AIMD cwnd, RAM/swap/disk telemetry, and liveness** (Workers, auth: `worker-bearer`)

Call every 15s. Stores a rolling telemetry sample in worker_heartbeats, and the latest load on the worker. Returns 404 if the worker was pruned, instructing it to re-register.

- **Request Schema:** `WorkerHeartbeatInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/worker-01/heartbeat -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d '{"inFlight":1,"cwnd":3,"rttEwmaMs":42,"ramFreeGb":64.2,"swapUsedMb":0,"diskFreeGb":240.5,"load":{"queues":[{"name":"film","resource":"gpu","limit":1,"slots":2,"running":1,"waiting":2}],"cpuBusy":0.31,"gpuBusy":0.84}}'
```

Response (200): `{"ok":true}`

### `POST /v1/workers/{workerId}/renew-lease`

**Extend active run lease TTL during long GPU or Remotion jobs** (Workers, auth: `worker-bearer`)

Extends lease_expires_at by leaseTtlSec (default 90s) for the holder of the named attempt, before the lease expires. The answer carries the granted leaseTtlSec, the new leaseExpiresAt (null when refused) and cancelRequested, true exactly while the run holds a pending cancel request. If renewed is false, the worker must abort the active job immediately; if cancelRequested is true, it stops the stage and completes the attempt, which ends the run cancelled.

- **Request Schema:** `WorkerRenewLeaseInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/worker-01/renew-lease -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d '{"runId":"run_abc123","attempt":1,"leaseTtlSec":120}'
```

Response (200): `{"ok":true,"renewed":true,"leaseTtlSec":120,"leaseExpiresAt":"2026-12-21T10:02:00.000Z","cancelRequested":false}`

### `POST /v1/workers/{workerId}/claim`

**Atomically claim the next queued run via BEGIN IMMEDIATE lease** (Workers, auth: `worker-bearer`)

At-most-one winner across concurrent workers. Emits run_claimed instrumentation event. Skips runs that are still backing off. A run is offered only to a worker that registered its workflow at its version, and whose registered capabilities cover those its next step was put down for. Returns {"job":null} while the worker is at its max_concurrency, while [spend] enforced = true and today's billed spend has reached daily_utc_max_millicents, or when no queue with room and spend headroom holds a run this worker can serve. While [spend] enforced = true the answer also carries spendLimits (perRunMaxMillicents, allowedBilledProviders, runSpentMillicents), which the worker must check before every paid provider call. passedOver is what the first run in line needs that this worker registered but left out of `available`: a worker that hears it for long should keep room for that run.

- **Request Schema:** `WorkerClaimInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/worker-01/claim -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d '{}'
```

Response (200): `{"job":{"id":"run_abc123","factory_id":"example-editorial","current_stage":"draft"}}`

### `POST /v1/workers/{workerId}/complete`

**Lease-fenced end of an attempt: artifact record, rubric score, spend, W3C span & events** (Workers, auth: `worker-bearer`)

Requires active ownership of the run lease (returns 409 conflict on stale/duplicate completions). After 3 identical failures in a row an alert is raised and the queue runs one at a time until a run passes; it never stops by itself.

- **Request Schema:** `WorkerCompleteInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/worker-01/complete -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d '{"runId":"run_abc123","attempt":1,"stageId":"publish","ok":true,"durationMs":18400,"costMillicents":1100,"providerId":"elevenlabs","rubricScore0to100":91}'
```

Response (200): `{"ok":true,"status":"passed","andonTriggered":false}`

### `POST /v1/workers/{workerId}/drain`

**Gracefully stop accepting new claims while finishing in-flight work** (Workers, auth: `tailscale-operator`)

Callable by Tailscale operators from the Dashboard or by the worker itself on shutdown.


```bash
curl -X POST $FACTORIFY_URL/v1/workers/worker-01/drain
```

Response (200): `{"ok":true,"status":"draining"}`

### `POST /v1/workers/{workerId}/deregister`

**Deregister worker, clean up heartbeats, and release leased runs immediately** (Workers, auth: `worker-bearer`)

Called on graceful SIGTERM/SIGINT after draining in-flight work. Each released run goes back on its queue after the retry backoff, is dead-lettered at the attempt limit, or ends cancelled when it holds a pending cancel request.


```bash
curl -X POST $FACTORIFY_URL/v1/workers/worker-01/deregister -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN"
```

Response (200): `{"ok":true,"deregistered":"worker-01","releasedRuns":0,"deadLetteredRuns":0,"cancelledRuns":0}`

### `GET /v1/queues`

**List all queues with how much runs now, how much may, and identical failures in a row** (Queues, auth: `tailscale-operator`)

`running` runs of at most `limit` may run at once. With `[adaptive_queues]` on, `adapting` is true, `limit` moves between `min_concurrency` and `max_concurrency`, and `last_signal` says why it last came down. Otherwise `limit` is `max_concurrency`.


```bash
curl $FACTORIFY_URL/v1/queues
```

Response (200): `{"queues":[{"id":"default","status":"active","running":1,"limit":2,"adapting":true,"last_signal":"rate_limit","max_concurrency":4}]}`

### `POST /v1/queues/{queueId}/push`

**Bulk enqueue up to 500 JSON items into a queue** (Queues, auth: `tailscale-operator`)

Validates runId allowlist, imprints runConfigSha256, deduplicates by input_sha256 (duplicateRunIds names the existing runs; one that failed, timed out or was cancelled or terminated does not count, so its input can be pushed again), and emits run_created per run. A runId that already exists with another factory or input refuses the whole batch with 409.

- **Request Schema:** `QueuePushBody`

```bash
curl -X POST $FACTORIFY_URL/v1/queues/default/push -H "Content-Type: application/json" -d '{"factoryId":"example-editorial","items":[{"title":"Sample Brief","payloadJson":"{}"}]}'
```

Response (200): `{"ok":true,"enqueued":["run_abc123"],"skippedDuplicates":0,"duplicateRunIds":[]}`

### `POST /v1/queues/{queueId}/push-csv`

**Bulk enqueue up to 500 CSV rows into a queue** (Queues, auth: `tailscale-operator`)

Parses header-mapped CSV lines safely with null-prototype records and emits run_created per run.

- **Query Parameters:**
  - `factoryId`: Target factory ID
  - `armId`: Optional bandit arm ID

```bash
curl -X POST "$FACTORIFY_URL/v1/queues/default/push-csv?factoryId=example-editorial" -H "Content-Type: text/csv" --data-binary $'title,topic
Brief 1,Queues'
```

Response (200): `{"ok":true,"enqueued":["run_abc123"],"skippedDuplicates":0,"duplicateRunIds":[]}`

### `POST /v1/queues/{queueId}/propose-topics`

**Deduplicate proposed topics against historical runs and enqueue unique ones** (Queues, auth: `tailscale-operator`)

Hashes factoryId + title + payloadJson to reject intra-batch and historical duplicates; parses payload identically to push.

- **Request Schema:** `TopicProposalInput`

```bash
curl -X POST $FACTORIFY_URL/v1/queues/default/propose-topics -H "Content-Type: application/json" -d '{"factoryId":"example-editorial","topics":[{"title":"Unique Topic","payloadJson":"{}"}]}'
```

Response (200): `{"ok":true,"accepted":[{"runId":"run_123","title":"Unique Topic"}],"rejected":[]}`

### `POST /v1/queues/{queueId}/pause`

**Pause queue intake (also supports /resume and /drain)** (Queues, auth: `tailscale-operator`)

Prevents workers from claiming queued items from this queue and records audit + queue_paused event.


```bash
curl -X POST $FACTORIFY_URL/v1/queues/default/pause
```

Response (200): `{"ok":true,"queueId":"default","status":"paused"}`

### `GET /v1/runs`

**Index-backed keyset cursor paginated runs (zero OFFSET scans)** (Runs & DAG, auth: `tailscale-operator`)

Uses SQLite row-value keyset seek (created_at, id) < (?, ?). Returns 400 on malformed cursor.

- **Query Parameters:**
  - `factoryId`: Filter by factory ID
  - `status`: Filter by status (queued, running, waiting-human-review, sleeping, passed, failed, rejected)
  - `bucket`: Server-side queue bucket (human-approval, in-flight, queued, paused, passed, all)
  - `stage`: Filter by the step a run is at
  - `unannotatedOnly`: true to return only unannotated runs
  - `onlyDisagreements`: true to return AI-vs-human disagreements
  - `search`: Escaped substring search on title, id, or step
  - `cursor`: Opaque base64url keyset cursor from previous page
  - `limit`: Page size (1..200, default 50)

```bash
curl "$FACTORIFY_URL/v1/runs?limit=50"
```

Response (200): `{"runs":[],"nextCursor":null,"hasMore":false,"totalCount":0}`

### `GET /v1/runs/{runId}`

**Fetch single run detail with artifacts, metrics, sessions, spans, events, and view config** (Runs & DAG, auth: `tailscale-operator`)

Complete hydrated inspection payload for one run.


```bash
curl $FACTORIFY_URL/v1/runs/run_abc123
```

Response (200): `{"run":{},"artifacts":[],"metrics":[],"sessions":[],"spans":[],"events":[]}`

### `GET /v1/runs/{runId}/spans`

**Fetch W3C trace spans for a run (flat waterfall or OTLP/JSON export)** (Runs & DAG, auth: `tailscale-operator`)

Pass ?format=otlp for OpenTelemetry OTLP/JSON export.

- **Query Parameters:**
  - `format`: flat (default) or otlp

```bash
curl "$FACTORIFY_URL/v1/runs/run_abc123/spans?format=otlp"
```

Response (200): `{"runId":"run_abc123","spans":[]}`

### `POST /v1/runs/{runId}/resume`

**Resume a run, or send it back to one of its steps** (Runs & DAG, auth: `tailscale-operator`)

fromStage names a step of the run (400 otherwise, and for a run without a workflow; 409 while a worker holds the run). The run forgets that step and everything that started after it finished; without fromStage it forgets only what failed and carries on. Supersedes pending approvals and records a run_reset event in the same transaction.

- **Request Schema:** `RunResumeInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_abc123/resume -H "Content-Type: application/json" -d '{"fromStage":"render","invalidateDownstream":true,"note":"Retry render"}'
```

Response (200): `{"ok":true,"runId":"run_abc123","fromStage":"render","status":"queued"}`

### `POST /v1/runs/{runId}/cancel`

**Cancel a run, at once or by a durable request its running attempt honours** (Runs & DAG, auth: `tailscale-operator`)

A queued, sleeping, paused or review-held run ends cancelled at once (200), with its open activities cancelled and every open run below it asked to cancel. A running run keeps its lease and gets one durable cancel request (202); the attempt's completion then ends it cancelled. A finished run is 409.

- **Request Schema:** `RunControlInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_abc123/cancel -H "Content-Type: application/json" -d '{"actor":"alice","reason":"Wrong brief"}'
```

Response (200): `{"ok":true,"runId":"run_abc123","status":"cancel_requested","fromStatus":"running","duplicate":false}`

### `POST /v1/runs/{runId}/terminate`

**Terminate an open run at once and take it off its worker** (Runs & DAG, auth: `tailscale-operator`)

Ends the run terminated, clears its lease, records actor and reason in the run event and the audit log, cancels its open activities and asks every open run below it to cancel. The former worker's completion is refused with 409 while its spend is still recorded once. A finished run is 409.

- **Request Schema:** `RunControlInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_abc123/terminate -H "Content-Type: application/json" -d '{"actor":"alice","reason":"Runaway spend"}'
```

Response (200): `{"ok":true,"runId":"run_abc123","status":"terminated","fromStatus":"running"}`

### `POST /v1/runs/{runId}/enrichments`

**Content-hash cached upsert of probed items, transcript, tags, custom-schema features & embeddings** (Runs & DAG, auth: `worker-bearer`)

Core generic enrichment envelope keyed by (runId, enricherId, artifactSha256, schemaVersion). Partial updates preserve omitted fields. Requires worker Bearer token.

- **Request Schema:** `EnrichmentUpsertInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_abc123/enrichments -H "Content-Type: application/json" -d '{"enricherId":"video-tags-v1","tags":["fast-hook"],"featuresJson":"{}"}'
```

Response (201): `{"ok":true,"id":"enr_abc123","cached":false}`

### `POST /v1/factories/{factoryId}/similarity`

**Find semantically or visually similar past runs via multimodal embedding cosine similarity** (Runs & DAG, auth: `tailscale-operator`)

Used by topic generators and explore arms to prevent repetitive near-duplicate outputs.

- **Request Schema:** `SimilarityQueryInput`

```bash
curl -X POST $FACTORIFY_URL/v1/factories/example-editorial/similarity -H "Content-Type: application/json" -d '{"embeddingVector":[0.9,0.1],"threshold":0.88}'
```

Response (200): `{"factoryId":"example-editorial","matches":[{"runId":"run_abc123","similarity":0.97}]}`

### `POST /v1/runs/{runId}/metrics`

**Record a generic metric observation against a run (also supports GET)** (Runs & DAG, auth: `tailscale-operator`)

Accepts manual, export, webhook, api, website, or connector observations. A metric with the key `score`, from 0 to 100, becomes the run's own score, so a run can finish without one and be scored later.

- **Request Schema:** `MetricIngestInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_abc123/metrics -H "Content-Type: application/json" -d '{"metricKey":"views_24h","value":1200,"unit":"count","source":"export"}'
```

Response (201): `{"ok":true,"id":"met_abc123"}`

### `GET /v1/artifacts/{runId}/{filename}`

**Stream final artifact with HTTP Range (206), strict MIME allowlist, and sandbox CSP** (Runs & DAG, auth: `tailscale-operator`)

Supports GET and HEAD streaming from private R2 or confined local artifact storage.


```bash
curl -H "Range: bytes=0-1023" $FACTORIFY_URL/v1/artifacts/run_abc123/short.mp4
```

Response (200): `(binary stream with Content-Range and sandbox CSP headers)`

### `GET /v1/approvals`

**List all pending DurableDeferred human approval gates** (Approvals & Annotations, auth: `tailscale-operator`)

Returns suspended runs awaiting human review.


```bash
curl $FACTORIFY_URL/v1/approvals
```

Response (200): `{"approvals":[]}`

### `POST /v1/approvals/{approvalId}/resolve`

**Resolve a pending DurableDeferred human approval gate (409 on double-resolve)** (Approvals & Annotations, auth: `tailscale-operator`)

Atomically resolves pending gate, records annotation with ai_passed, writes audit_log, and emits approval_resolved.

- **Request Schema:** `ApprovalResolveInput`

```bash
curl -X POST $FACTORIFY_URL/v1/approvals/apr_123/resolve -H "Content-Type: application/json" -d '{"decision":"approved","reviewer":"operator"}'
```

Response (200): `{"ok":true,"approvalId":"apr_123","runId":"run_abc123","nextStatus":"passed"}`

### `POST /v1/annotations`

**Record human annotation verdict & compute judge calibration (also supports GET)** (Approvals & Annotations, auth: `tailscale-operator`)

Persists human verdict, tags, and notes; emits annotation_recorded instrumentation event.

- **Request Schema:** `AnnotationCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/annotations -H "Content-Type: application/json" -d '{"runId":"run_abc123","factoryId":"example-editorial","verdict":"good","reviewer":"operator"}'
```

Response (201): `{"ok":true,"id":"ann_123"}`

### `PUT /v1/factories/{factoryId}/annotation-view`

**Persist customized Annotation Dashboard layout per factory (also GET and POST /reset)** (Approvals & Annotations, auth: `tailscale-operator`)

Stores toggled panels, quick defect tags, verdict hotkeys, autoPlay/autoAdvance, and mobileCompactMode.

- **Request Schema:** `AnnotationViewConfig`

```bash
curl -X PUT $FACTORIFY_URL/v1/factories/example-editorial/annotation-view -H "Content-Type: application/json" -d '{...}'
```

Response (200): `{"ok":true,"config":{}}`

### `GET /v1/events/log`

**Keyset cursor-paginated standardized instrumentation event ledger** (Instrumentation & Events, auth: `tailscale-operator`)

Queries immutable factory_events (schemaVersion 1.0.0) covering run_created, run_claimed, run_stage_completed, worker_lease_renewed, and UI events.

- **Query Parameters:**
  - `eventType`: Filter by canonical eventType (e.g. run_created, run_passed)
  - `runId`: Filter by run ID
  - `factoryId`: Filter by factory ID
  - `workerId`: Filter by worker ID
  - `cursor`: Opaque base64url keyset cursor
  - `limit`: Page size (1..200, default 50)

```bash
curl "$FACTORIFY_URL/v1/events/log?eventType=run_created&limit=50"
```

Response (200): `{"events":[],"hasMore":false,"nextCursor":null,"countsByType":[]}`

### `POST /v1/events/ingest`

**Ingest a standardized FactoryEventEnvelope from a worker, the CLI or the workbench** (Instrumentation & Events, auth: `worker-bearer`)

Validates against FactoryEventEnvelopeSchema; requires Bearer auth when source is `studio-worker` (any worker) or `cli`.

- **Request Schema:** `FactoryEventEnvelope`

```bash
curl -X POST $FACTORIFY_URL/v1/events/ingest -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d '{"eventId":"evt_01","schemaVersion":"1.0.0","eventType":"intermediate_evicted","occurredAt":"2026-12-21T00:00:00Z","source":"studio-worker","actor":"worker:w1","payload":{}}'
```

Response (201): `{"ok":true,"eventId":"evt_01"}`

### `GET /v1/events/schema`

**Draft 2020-12 JSON Schema for the standardized Factorify instrumentation envelope** (Instrumentation & Events, auth: `tailscale-operator`)

Auto-derived directly from FactoryEventEnvelopeSchema.


```bash
curl $FACTORIFY_URL/v1/events/schema
```

Response (200): `{"schema":{"type":"object","properties":{"eventType":{}}}}`

### `GET /v1/events`

**Live Server-Sent Events (SSE) stream of factory & worker events** (Instrumentation & Events, auth: `tailscale-operator`)

Broadcasts standardized lifecycle events and heartbeats with graceful SIGTERM shutdown.


```bash
curl -N $FACTORIFY_URL/v1/events
```

Response (200): `event: connected
data: {"ok":true}`

### `POST /v1/sessions`

**Upsert canonical SessionStore mapping (also supports GET /v1/sessions and /v1/sessions/{sessionId})** (Sessions, Bandits & Admin, auth: `worker-bearer`)

Maps internal sessionId to native harness IDs (Claude, Codex, ACP, Pi). Requires worker Bearer token.

- **Request Schema:** `SessionUpsertInput`

```bash
curl -X POST $FACTORIFY_URL/v1/sessions -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d '{"sessionId":"sess_01","protocol":"claude-agent-rpc","providerId":"claude","nativeSessionId":"uuid-1234"}'
```

Response (200): `{"ok":true,"sessionId":"sess_01"}`

### `POST /v1/bandits/gepa/trigger`

**Ask an agent for better instructions for one of a factory's agents (GEPA)** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Off by default: it needs `enabled = true` under `[gepa]` in config.toml, and `improve` on the factory. Answers with the run that learns from the factory's runs that went wrong. When it passes, its answer becomes a candidate arm, which no run uses until it is activated. Refused with 409 while one is under way or the day's limit is reached, and with 400 when there is nothing to learn from. `notice` says when the run waits because no online worker can ask the provider.

- **Request Schema:** `GepaTriggerInput`

```bash
curl -X POST $FACTORIFY_URL/v1/bandits/gepa/trigger -H "Content-Type: application/json" -d '{"factoryId":"example-editorial","agent":"writer"}'
```

Response (201): `{"ok":true,"runId":"run_gepa_4f0c1d2e3a4b","factoryId":"example-editorial","parentArmId":"arm-example-baseline","agent":"writer","learntFromRuns":3,"notice":null}`

### `GET /v1/bandits/funnel-templates`

**List shipped example funnel templates (short-form video, editorial article, lifecycle email)** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Starting templates users can customize with their own custom metric keys.


```bash
curl $FACTORIFY_URL/v1/bandits/funnel-templates
```

Response (200): `{"templates":[{"id":"template-short-form-video","entryMetricKey":"impressions"}]}`

### `POST /v1/bandits/funnel`

**Evaluate conditional stage attribution for any user-defined metric funnel + GEPA feedback** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Computes P(step[i] | step[i-1]) from arbitrary user-defined custom metrics and identifies the bottleneck stage.

- **Request Schema:** `FunnelEvalInput`

```bash
curl -X POST $FACTORIFY_URL/v1/bandits/funnel -H "Content-Type: application/json" -d '{"funnel":{"id":"custom","name":"Custom","entryMetricKey":"views","steps":[{"stageId":"hook","metricKey":"held","label":"Hold"}]},"metrics":{"views":1000,"held":250}}'
```

Response (200): `{"ok":true,"attribution":{"bottleneckStageId":"hook"},"gepaFeedback":"Bottleneck stage: hook..."}`

### `POST /v1/bandits/select`

**Sample next outer-loop arm via Thompson Sampling with 10% minimum allocation floor** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Executes two-level outer-loop arm allocation and emits bandit_arm_selected.

- **Request Schema:** `BanditSelectInput`

```bash
curl -X POST $FACTORIFY_URL/v1/bandits/select -H "Content-Type: application/json" -d '{"factoryId":"example-editorial","minShareFloor":0.1}'
```

Response (200): `{"ok":true,"selected":{"reason":"floor","draw":0.5}}`

### `POST /v1/bandits/decay`

**Apply weekly drift decay (default 0.95) across active bandit arms** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Fades older platform-algorithm observations so bandits stay responsive to distribution shift.

- **Request Schema:** `BanditDecayInput`

```bash
curl -X POST $FACTORIFY_URL/v1/bandits/decay -H "Content-Type: application/json" -d '{"decayFactor":0.95}'
```

Response (200): `{"ok":true,"updatedArms":4,"decayFactor":0.95}`

### `POST /v1/bandits/{armId}/status`

**Promote a candidate arm to active or retire a dominated arm (Kill-and-Spawn)** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Updates arm status with immutable audit_log and bandit_arm_status_changed event.

- **Request Schema:** `BanditArmStatusInput`

```bash
curl -X POST $FACTORIFY_URL/v1/bandits/arm_123/status -H "Content-Type: application/json" -d '{"status":"retired"}'
```

Response (200): `{"ok":true,"armId":"arm_123","status":"retired"}`

### `GET /v1/metrics/runtime`

**Control plane p50/p95/p99 HTTP latency, error counts, RSS memory, and SQLite WAL size** (Instrumentation & Events, auth: `tailscale-operator`)

Real-time operational health snapshot for dashboards and alerting.


```bash
curl $FACTORIFY_URL/v1/metrics/runtime
```

Response (200): `{"runtime":{"uptimeSec":120,"p95LatencyMs":4.2,"rssMb":58.4,"sqliteWalBytes":32768}}`

### `GET /v1/analytics`

**Aggregated dashboard chart series (hourly throughput, rubric histogram, worker history, event counts)** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Single SQLite round-trip backing Dashboard SVG charts.


```bash
curl $FACTORIFY_URL/v1/analytics
```

Response (200): `{"statusCounts":[],"stageCounts":[],"scoreBuckets":[],"hourlyThroughput":[],"workerHistory":[],"eventCounts":[],"bucketCounts":{"all":10,"humanApproval":2,"inFlight":1,"queued":1,"paused":0,"passed":6}}`

### `GET /v1/audit`

**Keyset cursor-paginated immutable audit log** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Protected by SQLite BEFORE UPDATE and BEFORE DELETE immutability triggers.

- **Query Parameters:**
  - `cursor`: Opaque keyset cursor
  - `limit`: Page size (1..200, default 30)

```bash
curl "$FACTORIFY_URL/v1/audit?limit=30"
```

Response (200): `{"items":[],"hasMore":false,"nextCursor":null}`

### `POST /v1/admin/backup-db`

**Run mutex-guarded SQLite WAL VACUUM INTO backup to R2 and prune expired snapshots** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Uses private 0o700 temp directory, PRAGMA integrity_check, and 24 hourly / 30 daily R2 retention.


```bash
curl -X POST $FACTORIFY_URL/v1/admin/backup-db
```

Response (200): `{"ok":true,"integrityOk":true,"r2Key":"backups/sqlite/factorify.db","prunedCount":0}`

### `GET /v1/openapi.json`

**Auto-generated OpenAPI 3.1.0 specification derived directly from Effect Schemas** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Verified byte-for-byte in CI by apps/control-plane/src/docs-sync.test.ts.


```bash
curl $FACTORIFY_URL/v1/openapi.json
```

Response (200): `{"openapi":"3.1.0","info":{"title":"Factorify Control Plane & Worker API","version":"1.0.0"}}`

### `POST /v1/mcp`

**MCP endpoint: one tool per control-plane use case** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Stateless streamable-HTTP MCP server with JSON responses. Tools are derived from the use-case catalog; each call runs its use case with the same auth, caller identification and error body as its HTTP route, so worker tools need the worker Bearer token on the MCP request.


```bash
curl -X POST $FACTORIFY_URL/v1/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Response (200): `{"result":{"tools":[{"name":"schedules_create","title":"POST /v1/schedules"}]},"jsonrpc":"2.0","id":1}`

### `GET /v1/config`

**Read redacted control plane configuration (spend caps, alerts, retries, limits)** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Returns active Factorify config with all secrets/tokens redacted.


```bash
curl $FACTORIFY_URL/v1/config
```

Response (200): `{"config":{"spend":{"enforced":true,"perRunMaxMillicents":25000},"retry":{"maxAttempts":5}}}`

### `GET /v1/factories`

**List all loaded factory definitions from core and vertical plugins** (Runs & DAG, auth: `tailscale-operator`)

Returns registered factories, their workflows, output types, and approval modes.


```bash
curl $FACTORIFY_URL/v1/factories
```

Response (200): `{"factories":[{"id":"example-editorial","output_type":"text/markdown"}]}`

### `GET /v1/factories/{factoryId}/annotation-view`

**Fetch persisted per-factory Annotation Dashboard layout config** (Approvals & Annotations, auth: `tailscale-operator`)

Returns SQLite-persisted AnnotationViewConfig (or factory default preset).


```bash
curl $FACTORIFY_URL/v1/factories/example-editorial/annotation-view
```

Response (200): `{"factoryId":"example-editorial","config":{"autoPlay":true,"autoAdvance":true}}`

### `POST /v1/factories/{factoryId}/annotation-view/reset`

**Reset a factory Annotation Dashboard layout back to its default preset** (Approvals & Annotations, auth: `tailscale-operator`)

Discards custom layout edits and restores the view the factory's vertical plugin supplies, or the generic default AnnotationViewConfig when it supplies none.


```bash
curl -X POST $FACTORIFY_URL/v1/factories/example-editorial/annotation-view/reset
```

Response (200): `{"ok":true,"factoryId":"example-editorial","config":{"autoPlay":true}}`

### `POST /v1/queues/{queueId}/resume`

**Resume a paused or draining intake queue** (Queues, auth: `tailscale-operator`)

Transitions queue status back to active so workers can resume claiming runs.


```bash
curl -X POST $FACTORIFY_URL/v1/queues/intake-default/resume
```

Response (200): `{"ok":true,"queueId":"intake-default","status":"active"}`

### `POST /v1/queues/{queueId}/drain`

**Drain an intake queue so in-flight runs finish without claiming new work** (Queues, auth: `tailscale-operator`)

Transitions queue status to draining and records immutable audit log.


```bash
curl -X POST $FACTORIFY_URL/v1/queues/intake-default/drain
```

Response (200): `{"ok":true,"queueId":"intake-default","status":"draining"}`

### `GET /v1/runs/{runId}/enrichments`

**List all content-hash cached enrichments (media probes, tags, transcripts, embeddings) for a run** (Runs & DAG, auth: `tailscale-operator`)

Returns array-first probed media item metadata and custom vertical enricher rows.


```bash
curl $FACTORIFY_URL/v1/runs/run_123/enrichments
```

Response (200): `{"runId":"run_123","enrichments":[{"enricher_id":"core-media-probe","tags_json":"[]"}]}`

### `GET /v1/runs/{runId}/metrics`

**List recorded custom real-world metrics for a run** (Runs & DAG, auth: `tailscale-operator`)

Returns generic metric observations (export, website, webhook, api) tied to runId.


```bash
curl $FACTORIFY_URL/v1/runs/run_123/metrics
```

Response (200): `{"metrics":[{"metric_key":"views","value":1200,"source":"export"}]}`

### `GET /v1/annotations`

**List recorded human annotations (optionally filtered by factoryId)** (Approvals & Annotations, auth: `tailscale-operator`)

Returns verdict history, rubric criterion toggles, and reviewer notes.

- **Query Parameters:**
  - `factoryId`: Optional factory ID filter

```bash
curl "$FACTORIFY_URL/v1/annotations?factoryId=example-editorial"
```

Response (200): `{"annotations":[{"id":"ann_123","run_id":"run_123","verdict":"good"}]}`

### `GET /v1/bandits`

**List bandit arms with 95% Beta credible intervals and per-factory Kill-and-Spawn recommendations** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Evaluates Kill-and-Spawn independently per factory so unrelated factories never cross-compare.

- **Query Parameters:**
  - `factoryId`: Optional factory ID filter

```bash
curl "$FACTORIFY_URL/v1/bandits?factoryId=example-editorial"
```

Response (200): `{"arms":[],"killAndSpawn":{"leaderArmId":null,"retireArmIds":[]},"metrics":[]}`

### `GET /v1/sessions`

**List canonical-to-native agent session mappings** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Maps canonical Factorify sessionId to native harness IDs (Claude UUID, agy conv, Codex thread, pi file).

- **Query Parameters:**
  - `runId`: Optional run ID filter

```bash
curl $FACTORIFY_URL/v1/sessions
```

Response (200): `{"sessions":[{"session_id":"sess_123","protocol":"claude-agent-rpc"}]}`

### `GET /v1/sessions/{sessionId}`

**Fetch one canonical agent session mapping by sessionId** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Returns full session metadata for resuming or forking after process restart.


```bash
curl $FACTORIFY_URL/v1/sessions/sess_123
```

Response (200): `{"session":{"session_id":"sess_123","native_session_id":"uuid-123"}}`

### `GET /v1/spend`

**Read current UTC daily cash spend totals and recent spend entries** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Tracks billed provider spend against Factorify preflight spend caps.


```bash
curl $FACTORIFY_URL/v1/spend
```

Response (200): `{"todayMillicents":0,"entries":[]}`

### `GET /v1/alerts`

**List operational alerts** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Returns active and acknowledged alerts triggered by consecutive failures or health checks.


```bash
curl $FACTORIFY_URL/v1/alerts
```

Response (200): `{"alerts":[]}`

### `POST /v1/alerts/{alertId}/ack`

**Acknowledge an active operational alert** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Marks the alert acknowledged with timestamp and records an immutable audit entry.


```bash
curl -X POST $FACTORIFY_URL/v1/alerts/alrt_123/ack
```

Response (200): `{"ok":true,"alertId":"alrt_123"}`

### `GET /v1/docs`

**Interactive HTML API documentation portal rendered from live Effect Schemas** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Always in sync with /v1/openapi.json and docs/WORKER-API.md.


```bash
curl $FACTORIFY_URL/v1/docs
```

Response (200): `<!doctype html><html>...</html>`

### `GET /v1/docs/worker-api.md`

**Auto-generated Markdown API guide matching docs/WORKER-API.md** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Plain Markdown reference suitable for coding agents and worker authors.


```bash
curl $FACTORIFY_URL/v1/docs/worker-api.md
```

Response (200): `# Factorify Worker & Control Plane API Reference`

### `POST /v1/queues`

**Create or update a queue (no spend cap by default) and sync to config.toml** (Queues, auth: `tailscale-operator`)

Persists the queue in SQLite and appends/updates its [[queues]] entry in config.toml. A new queue has no spend cap unless spendCapMillicents is provided; for an existing id, fields left out keep their current values (send spendCapMillicents: null to remove a cap).

- **Request Schema:** `QueueCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/queues -H "Content-Type: application/json" -d '{"id":"video-render","kind":"resource","maxConcurrency":2}'
```

Response (201): `{"ok":true,"queue":{"id":"video-render","spend_cap_millicents":null},"configSynced":true}`

### `GET /v1/runs/{runId}/hierarchy`

**Fetch Temporal-style workflow hierarchy (breadcrumb, sub-workflows tree, activities, spans, events, agent turns)** (Runs & DAG, auth: `tailscale-operator`)

Single read endpoint backing the run-level Temporal Compact, Timeline, Event History, and DAG views plus the T3 multimodal agent drawer.

- **Query Parameters:**
  - `eventLimit`: Max raw events to return (default 500)
  - `sessionId`: Optional canonical session ID for fork-aware thread resolution

```bash
curl $FACTORIFY_URL/v1/runs/run_123/hierarchy
```

Response (200): `{"run":{},"breadcrumb":[],"childrenTree":[],"activities":[],"activitiesByStage":{},"spans":[],"events":[],"sessions":[],"agentThread":[]}`

### `POST /v1/runs/{parentRunId}/children`

**Spawn a first-class child sub-workflow linked to a parent run and step** (Runs & DAG, auth: `tailscale-operator`)

Creates a nested child run (up to depth 8) and records a linked child_workflow activity row on the parent run.

- **Request Schema:** `ChildWorkflowSpawnInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_123/children -H "Content-Type: application/json" -d '{"parentStageId":"render","factoryId":"example-editorial","title":"Scene 1 sub-workflow","payloadJson":"{}"}'
```

Response (201): `{"ok":true,"childRunId":"run_child_1","parentRunId":"run_123","depth":1,"status":"queued"}`

### `GET /v1/runs/{runId}/activities`

**List durable Temporal-style activities and attempt history for a run** (Runs & DAG, auth: `tailscale-operator`)

Preserves every scheduled/running/failed/completed attempt even after the run is sent back.

- **Query Parameters:**
  - `stageId`: Only those of this step

```bash
curl $FACTORIFY_URL/v1/runs/run_123/activities
```

Response (200): `{"runId":"run_123","activities":[],"activitiesByStage":{}}`

### `POST /v1/runs/{runId}/activities`

**Record or update a Temporal-style activity execution row** (Runs & DAG, auth: `worker-bearer`)

Called by workers to track attempt count, worker ID, session ID, timing, input/output JSON, and failure details.

- **Request Schema:** `RunActivityUpsertInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_123/activities -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d '{"workerId":"worker-01","attempt":1,"stageId":"generate","activityName":"generate","activityKind":"agent","status":"running"}'
```

Response (200): `{"ok":true,"activity":{"id":"act_123","attempt":1,"status":"running"}}`

### `GET /v1/runs/{runId}/attachments`

**List uploaded multimodal image/video attachments for a run** (Runs & DAG, auth: `tailscale-operator`)

Returns stored attachment artifact metadata and streamable /v1/artifacts URLs.


```bash
curl $FACTORIFY_URL/v1/runs/run_123/attachments
```

Response (200): `{"runId":"run_123","attachments":[]}`

### `POST /v1/runs/{runId}/attachments`

**Upload a validated PNG/JPEG/WebP/MP4/WebM attachment for multimodal agent DAG resume** (Runs & DAG, auth: `tailscale-operator`)

Verifies magic bytes against declared Content-Type, enforces 15 MiB image / 100 MiB video limits, and stores in R2 or confined local storage.


```bash
curl -X POST "$FACTORIFY_URL/v1/runs/run_123/attachments?filename=frame.png" -H "Content-Type: image/png" --data-binary @frame.png
```

Response (200): `{"ok":true,"attachment":{"artifactId":"art_123","mimeType":"image/png","mediaUrl":"/v1/artifacts/run_123/att_123-frame.png"}}`

### `PUT /v1/workers/{workerId}/runs/{runId}/files/{name}`

**Send a finished file of a run the worker holds** (Workers, auth: `worker-bearer`)

For workers with neither R2 nor the shared artifacts folder. The worker must hold the run's attempt, the bytes must match x-artifact-sha256, and [storage] worker_upload_max_mb limits the size. Stored in R2 when the control plane has it, else under the artifacts root, and served by /v1/artifacts at once.

- **Query Parameters:**
  - `attempt`: The attempt the worker claimed (required)

```bash
curl -X PUT "$FACTORIFY_URL/v1/workers/worker-01/runs/run_123/files/clip.mp4?attempt=1" -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: video/mp4" -H "x-artifact-sha256: $(shasum -a 256 clip.mp4 | cut -d' ' -f1)" --data-binary @clip.mp4
```

Response (200): `{"uri":"file:///artifacts/run_123/attempt-1/clip.mp4","sha256":"9f86d081...","mimeType":"video/mp4","bytes":1048576}`

### `GET /v1/workers/{workerId}/runs/{runId}/published-file`

**Read a published file by the file:// address a step was given** (Workers, auth: `worker-bearer`)

For the worker that holds the run's attempt. The address may name a file of any run, and still works after the file has moved from the artifacts folder to R2.

- **Query Parameters:**
  - `attempt`: The attempt the worker claimed (required)
  - `uri`: The file:// address of the published file (required)

```bash
curl -G "$FACTORIFY_URL/v1/workers/worker-01/runs/run_123/published-file" -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -d attempt=2 --data-urlencode uri=file:///artifacts/run_123/attempt-1/clip.mp4 -o clip.mp4
```

Response (200): `(binary file)`

### `GET /v1/runs/{runId}/messages`

**List T3-style agent conversation turns for a run or forked session lineage** (Runs & DAG, auth: `tailscale-operator`)

When sessionId is supplied, reconstructs parent session history up to forked_from_turn automatically.

- **Query Parameters:**
  - `sessionId`: Optional canonical session ID
  - `stageId`: Only those of this step

```bash
curl $FACTORIFY_URL/v1/runs/run_123/messages
```

Response (200): `{"runId":"run_123","messages":[]}`

### `POST /v1/runs/{runId}/messages`

**Append an agent conversation turn with optional run-scoped attachment IDs** (Runs & DAG, auth: `worker-bearer`)

Persists user, assistant, system, or tool turns in agent_messages.

- **Request Schema:** `AgentMessageCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_123/messages -H "Content-Type: application/json" -d '{"sessionId":"ses_1","stageId":"generate","role":"assistant","contentText":"Draft complete"}'
```

Response (201): `{"ok":true,"message":{"id":"msg_123","turn_index":0}}`

### `GET /v1/bandits/provider-quotas`

**Read multi-provider weekly quota snapshots and computed bandit pacing weights** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Supports opt-in pacing across multiple coding-model bandit arms to maximize weekly subscription utilization without breaching reserve floors.


```bash
curl $FACTORIFY_URL/v1/bandits/provider-quotas
```

Response (200): `{"config":{"enabled":false},"quotas":[],"weights":[]}`

### `POST /v1/bandits/provider-quotas`

**Upsert a provider weekly/window quota snapshot for opt-in bandit pacing** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Updates weekly remaining %, 5h window remaining %, reset timestamp, and reserve floor %.

- **Request Schema:** `ProviderQuotaUpsertInput`

```bash
curl -X POST $FACTORIFY_URL/v1/bandits/provider-quotas -H "Content-Type: application/json" -d '{"providerId":"claude","weeklyRemainingPct":75,"weeklyResetAt":"2026-12-28T00:00:00Z"}'
```

Response (200): `{"ok":true,"quota":{"provider_id":"claude","weekly_remaining_pct":75},"weight":{"pacingMultiplier":1.4}}`

### `GET /v1/runs/{runId}/stream-events`

**List normalized T3-style client-to-agent streaming work-log, reasoning, tool-call, and compaction items** (Runs & DAG, auth: `tailscale-operator`)

Returns chronological protocol-agnostic agent stream items, the same for every provider.

- **Query Parameters:**
  - `sessionId`: Optional canonical session ID filter
  - `stageId`: Only those of this step

```bash
curl $FACTORIFY_URL/v1/runs/run_123/stream-events
```

Response (200): `{"runId":"run_123","items":[]}`

### `POST /v1/runs/{runId}/stream-events`

**Upsert or append a live streaming agent protocol item (reasoning, tool call, file diff, command output, token usage)** (Runs & DAG, auth: `worker-bearer`)

Broadcasts real-time agent.stream SSE events to connected Workbenches and persists structured T3 work-log items.

- **Request Schema:** `AgentStreamItemUpsertInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_123/stream-events -H "Content-Type: application/json" -d '{"sessionId":"ses_1","stageId":"build","itemType":"command_execution","status":"completed","title":"pnpm test","detailText":"302 passed"}'
```

Response (200): `{"ok":true,"item":{"id":"itm_123","item_type":"command_execution","status":"completed"}}`

### `POST /v1/runs/{runId}/compact`

**Compact an agent session context window and insert a T3-style TimelineSystemDivider compaction boundary** (Runs & DAG, auth: `tailscale-operator`)

Reduces active context token footprint, records a context_compaction stream boundary, and emits live SSE updates.

- **Request Schema:** `SessionCompactInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_123/compact -H "Content-Type: application/json" -d '{"sessionId":"ses_1","keepRecentTurns":2}'
```

Response (200): `{"ok":true,"sessionId":"ses_1","beforeTokens":84000,"afterTokens":23520}`

### `GET /v1/runs/{runId}/signals`

**List durable workflow signals for a run** (Runs & DAG, auth: `tailscale-operator`)

Lists waiting, delivered, and consumed DurableDeferred workflow signals (including human_approval signals) for the run.


```bash
curl $FACTORIFY_URL/v1/runs/run_123/signals
```

Response (200): `{"runId":"run_123","signals":[{"id":"sig_1","signal_name":"human_approval:final","status":"waiting"}]}`

### `POST /v1/runs/{runId}/signals`

**Send a durable runtime signal to a workflow run** (Runs & DAG, auth: `tailscale-operator`)

Delivers a named JSON signal payload to a running or suspended workflow. Fulfills matching waiting DurableDeferred tokens (or buffers for later await), and resolves linked human_approval gates when signalName is human_approval or human_approval:<gateId> (409 when no review waits for that decision).

- **Request Schema:** `SendWorkflowSignalInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_123/signals -H "Content-Type: application/json" -d '{"signalName":"human_approval","payloadJson":"{\"decision\":\"approved\",\"reviewer\":\"operator\"}","wakeRun":true}'
```

Response (200): `{"ok":true,"matchedWaiter":true,"resolvedApprovalId":"apr_1","nextRunStatus":"queued"}`

### `POST /v1/runs/{runId}/signals/await`

**Await or consume a durable runtime signal** (Runs & DAG, auth: `worker-bearer`)

Worker/workflow endpoint to await a named DurableDeferred signal. Immediately consumes buffered delivered signals or registers a zero-cost waiting token.

- **Request Schema:** `AwaitWorkflowSignalInput`

```bash
curl -X POST $FACTORIFY_URL/v1/runs/run_123/signals/await -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"signalName":"override_params","stageId":"build","workerId":"studio-1","attempt":1}'
```

Response (200): `{"ok":true,"status":"waiting","signal":{"id":"sig_2","signal_name":"override_params","status":"waiting"}}`

### `GET /v1/schedules`

**List durable Effect Cron workflow schedules** (Runs & DAG, auth: `tailscale-operator`)

Lists all active and paused schedules with Effect Cron-computed upcomingRuns previews and cron presets.


```bash
curl $FACTORIFY_URL/v1/schedules
```

Response (200): `{"schedules":[{"id":"sch_1","name":"Morning Batch","cron_expr":"0 7 * * *","timezone":"Europe/London","status":"active","upcomingRuns":["2026-12-22T07:00:00.000Z"]}]}`

### `POST /v1/schedules`

**Create a durable workflow schedule** (Runs & DAG, auth: `tailscale-operator`)

Creates a SQLite-backed cron schedule validated with Effect Cron.parse, supporting overlap policies (skip, allow, buffer_one, cancel_other) and batch sizes.

- **Request Schema:** `ScheduleCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/schedules -H "Content-Type: application/json" -d '{"name":"Daily Morning Batch","factoryId":"example-editorial","cronExpr":"0 7 * * *","timezone":"Europe/London","overlapPolicy":"skip","batchSize":3}'
```

Response (201): `{"ok":true,"schedule":{"id":"sch_1","status":"active","next_run_at":"2026-12-22T07:00:00.000Z"}}`

### `PATCH /v1/schedules/{scheduleId}`

**Update, pause, or resume a workflow schedule** (Runs & DAG, auth: `tailscale-operator`)

Updates cron expression, timezone, overlap policy, payload, or active/paused status and recomputes next_run_at via Effect Cron.

- **Request Schema:** `ScheduleUpdateInput`

```bash
curl -X PATCH $FACTORIFY_URL/v1/schedules/sch_1 -H "Content-Type: application/json" -d '{"status":"paused"}'
```

Response (200): `{"ok":true,"schedule":{"id":"sch_1","status":"paused"}}`

### `POST /v1/schedules/{scheduleId}/trigger`

**Trigger a workflow schedule immediately** (Runs & DAG, auth: `tailscale-operator`)

Enqueues the schedule batch immediately without waiting for next_run_at.


```bash
curl -X POST $FACTORIFY_URL/v1/schedules/sch_1/trigger
```

Response (200): `{"ok":true,"outcome":"triggered","createdRunIds":["run_sched_1"]}`

### `DELETE /v1/schedules/{scheduleId}`

**Delete a workflow schedule** (Runs & DAG, auth: `tailscale-operator`)

Removes a schedule from SQLite. Previously triggered workflow runs are preserved.


```bash
curl -X DELETE $FACTORIFY_URL/v1/schedules/sch_1
```

Response (200): `{"ok":true,"deleted":true,"scheduleId":"sch_1"}`

### `POST /v1/bandits/arms`

**Create a new bandit arm from typed factory payload inputs** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

Validates a typed JSON payload for a factory, computes a deterministic configHash, creates a new active or candidate bandit arm, and makes it immediately selectable in Schedules and Thompson Sampling.

- **Request Schema:** `BanditArmCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/bandits/arms -H "Content-Type: application/json" -d '{"factoryId":"example-editorial","slug":"claude-fast-hook","role":"explore","status":"active","configJson":"{\"codingProvider\":\"claude\",\"temperature\":0.35}"}'
```

Response (201): `{"ok":true,"arm":{"id":"arm_123","slug":"claude-fast-hook","status":"active"},"configHash":"a1b2c3d4e5f60708"}`

### `GET /v1/factories/{factoryId}/workflow-view`

**Get headless workflow detail page view configuration for a factory** (Runs & DAG, auth: `tailscale-operator`)

Returns the persisted WorkflowDetailViewConfig (default tab, visible tabs, section order/expansion, action toggles, custom metadata fields, and custom panels) or the default view.


```bash
curl $FACTORIFY_URL/v1/factories/example-editorial/workflow-view
```

Response (200): `{"factoryId":"example-editorial","config":{"defaultTab":"compact","visibleTabs":["compact","timeline","history","dag"]}}`

### `PUT /v1/factories/{factoryId}/workflow-view`

**Update headless workflow detail page view configuration for a factory** (Runs & DAG, auth: `tailscale-operator`)

Allows any headless consumer, CLI, vertical plugin, or UI to customize individual workflow detail views without changing frontend code.

- **Request Schema:** `WorkflowDetailViewConfig`

```bash
curl -X PUT $FACTORIFY_URL/v1/factories/example-editorial/workflow-view -H "Content-Type: application/json" -d '{"defaultTab":"dag","visibleTabs":["compact","dag"],"sections":[],"actions":{"sendSignal":true,"agentThread":true,"annotate":true,"spawnSubWorkflow":true,"resumeFromStage":true},"customMetadataFields":[],"customPanels":[]}'
```

Response (200): `{"ok":true,"factoryId":"example-editorial","config":{"defaultTab":"dag"}}`

### `POST /v1/factories/{factoryId}/workflow-view/reset`

**Reset workflow detail view configuration to defaults** (Runs & DAG, auth: `tailscale-operator`)

Deletes the custom workflow view override for a factory and restores the default view.


```bash
curl -X POST $FACTORIFY_URL/v1/factories/example-editorial/workflow-view/reset
```

Response (200): `{"ok":true,"factoryId":"example-editorial","config":{"defaultTab":"compact"}}`

### `GET /v1/schedules/{scheduleId}`

**Read one schedule.** (Runs & DAG, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/schedules/{scheduleId}
```

Response: 200

### `GET /v1/runs/{runId}/entries`

**List what a run's typed workflow has done and waits for, in the order it started, with the entries it was sent back past.** (Runs & DAG, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/runs/{runId}/entries
```

Response: 200

### `GET /v1/service-accounts`

**List the service accounts with their role and when each was last used or revoked; tokens are never shown.** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/service-accounts
```

Response: 200

### `POST /v1/service-accounts`

**Create a named operator or worker token. The token is in this answer only.** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `ServiceAccountsCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/service-accounts -H "Content-Type: application/json" -d @body.json
```

Response: 201

### `DELETE /v1/service-accounts/{accountId}`

**Revoke a service account, so its token stops working at once.** (Sessions, Bandits & Admin, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl -X DELETE $FACTORIFY_URL/v1/service-accounts/{accountId}
```

Response: 200

### `POST /v1/workers/{workerId}/open-run`

**Read what a worker needs to carry out the typed workflow of a run it claimed: its input, and every entry already finished.** (Workers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `WorkersOpenRunInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/{workerId}/open-run -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/{workerId}/start-step`

**Start a step of a typed workflow: do the work, take the outcome it already has, or stop because the run is being cancelled.** (Workers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `WorkersStartStepInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/{workerId}/start-step -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/{workerId}/finish-step`

**Save how a step of a typed workflow ended, with its cost, score and file; a retryable failure is not saved while the run has attempts left.** (Workers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `WorkersFinishStepInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/{workerId}/finish-step -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/{workerId}/stop-step`

**Record what a step of a typed workflow had cost when it was stopped before it ended; it keeps no outcome.** (Workers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `WorkersStopStepInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/{workerId}/stop-step -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/{workerId}/ask-wait`

**Start a review, timer, signal or child run of a typed workflow, or read its answer; asking again changes nothing.** (Workers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `WorkersAskWaitInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/{workerId}/ask-wait -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/{workerId}/leave-run`

**Let go of a run whose workflow waits, needs another worker, or must retry a step.** (Workers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `WorkersLeaveRunInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/{workerId}/leave-run -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/{workerId}/finish-run`

**End a run with what its typed workflow returned, or failed with.** (Workers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `WorkersFinishRunInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/{workerId}/finish-run -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/credentials/resolve`

**Give a worker a provider's decrypted credentials. Only a worker holding the bearer token may call it.** (Providers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `ProvidersResolveCredentialsInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/credentials/resolve -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/oauth/poll`

**Hand a worker the sign-in flows waiting for it, the codes operators have submitted, and the enabled providers.** (Providers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `ProvidersPollOAuthInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/oauth/poll -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/workers/oauth/update`

**Record a worker's progress on a sign-in flow and the sign-in state and models it found for each provider.** (Providers, auth: `worker-bearer`)

Needs the worker Bearer token.

- **Request Schema:** `ProvidersReportOAuthInput`

```bash
curl -X POST $FACTORIFY_URL/v1/workers/oauth/update -H "Authorization: Bearer $FACTORIFY_WORKER_TOKEN" -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `GET /v1/providers`

**List every provider with its sign-in state and its models, each with the settings it takes. Keys appear only as a masked hint.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/providers
```

Response: 200

### `POST /v1/providers`

**Add a custom provider, optionally with an API key stored encrypted.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `ProvidersCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/providers -H "Content-Type: application/json" -d @body.json
```

Response: 201

### `POST /v1/providers/{providerId}/oauth/start`

**Start a sign-in flow for a provider, for a worker to pick up and drive.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `ProvidersStartOAuthInput`

```bash
curl -X POST $FACTORIFY_URL/v1/providers/{providerId}/oauth/start -H "Content-Type: application/json" -d @body.json
```

Response: 201

### `GET /v1/providers/{providerId}/oauth/flows/{flowId}`

**Read a sign-in flow: its status, sign-in URL and the worker's last message.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/providers/{providerId}/oauth/flows/{flowId}
```

Response: 200

### `POST /v1/providers/{providerId}/oauth/flows/{flowId}/code`

**Pass the one-time code the operator copied from the sign-in page to the worker's login.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `ProvidersSubmitOAuthCodeInput`

```bash
curl -X POST $FACTORIFY_URL/v1/providers/{providerId}/oauth/flows/{flowId}/code -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/providers/{providerId}/oauth/flows/{flowId}/cancel`

**Cancel a sign-in flow. A flow that has already ended keeps its final state.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl -X POST $FACTORIFY_URL/v1/providers/{providerId}/oauth/flows/{flowId}/cancel
```

Response: 200

### `DELETE /v1/providers/{providerId}/key`

**Remove a provider's stored API key, returning it to OAuth sign-in.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl -X DELETE $FACTORIFY_URL/v1/providers/{providerId}/key
```

Response: 200

### `PUT /v1/providers/{providerId}`

**Change a provider's name, auth mode, key, paths, base URL or default model, or turn it off.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `ProvidersUpdateInput`

```bash
curl -X PUT $FACTORIFY_URL/v1/providers/{providerId} -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `DELETE /v1/providers/{providerId}`

**Delete a custom provider. Built-in providers cannot be deleted.** (Providers, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl -X DELETE $FACTORIFY_URL/v1/providers/{providerId}
```

Response: 200

### `GET /v1/webhooks`

**List every webhook trigger. Signing secrets appear only as a hint.** (Webhooks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/webhooks
```

Response: 200

### `POST /v1/webhooks`

**Create a signed webhook trigger for a factory. Its signing secret is returned this once.** (Webhooks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `WebhooksCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/webhooks -H "Content-Type: application/json" -d @body.json
```

Response: 201

### `POST /v1/webhooks/{triggerId}/ingest`

**Accept a signed delivery: verify its signature, skip duplicates and filtered events, enqueue a run.** (Webhooks, auth: `signed-webhook`)

Verified against the trigger's HMAC signature over the exact body sent. A body counts once; to send the same one again, sign `<delivery id>.<body>`.


```bash
curl -X POST $FACTORIFY_URL/v1/webhooks/{triggerId}/ingest --data-binary @body.json
```

Response: 200

### `POST /v1/webhooks/{triggerId}/test`

**Send a trigger a delivery of your own, to check its filters and mapping.** (Webhooks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl -X POST $FACTORIFY_URL/v1/webhooks/{triggerId}/test --data-binary @body.json
```

Response: 200

### `GET /v1/webhooks/{triggerId}/deliveries`

**List a trigger's recent deliveries and what became of each.** (Webhooks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/webhooks/{triggerId}/deliveries
```

Response: 200

### `PUT /v1/webhooks/{triggerId}`

**Rename a trigger, pause or resume it, or change its queue, arm or filters.** (Webhooks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `WebhooksUpdateInput`

```bash
curl -X PUT $FACTORIFY_URL/v1/webhooks/{triggerId} -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `DELETE /v1/webhooks/{triggerId}`

**Delete a webhook trigger and its delivery log. Runs it already created are kept.** (Webhooks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl -X DELETE $FACTORIFY_URL/v1/webhooks/{triggerId}
```

Response: 200

### `GET /v1/benchmarks`

**List every benchmark suite with its case count, run count and last winning arm.** (Benchmarks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/benchmarks
```

Response: 200

### `POST /v1/benchmarks`

**Create an empty benchmark suite for a factory.** (Benchmarks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `BenchmarksCreateInput`

```bash
curl -X POST $FACTORIFY_URL/v1/benchmarks -H "Content-Type: application/json" -d @body.json
```

Response: 201

### `DELETE /v1/benchmarks/{suiteId}/cases/{caseId}`

**Take one case out of a suite. Answers 404 with ok false when the suite has no such case.** (Benchmarks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl -X DELETE $FACTORIFY_URL/v1/benchmarks/{suiteId}/cases/{caseId}
```

Response: 200

### `POST /v1/benchmarks/{suiteId}/cases`

**Freeze a run as a case of a suite. Suite id `auto` uses, or creates, the run's factory suite.** (Benchmarks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `BenchmarksAddCaseInput`

```bash
curl -X POST $FACTORIFY_URL/v1/benchmarks/{suiteId}/cases -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/benchmarks/{suiteId}/run`

**Replay every case of a suite offline against the given arms (default: up to four of the factory's arms) and rank them.** (Benchmarks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `BenchmarksReplayInput`

```bash
curl -X POST $FACTORIFY_URL/v1/benchmarks/{suiteId}/run -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `POST /v1/benchmarks/{suiteId}/promote`

**Make an arm of the suite's factory active in the live rotation, after it won a replay.** (Benchmarks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.

- **Request Schema:** `BenchmarksPromoteInput`

```bash
curl -X POST $FACTORIFY_URL/v1/benchmarks/{suiteId}/promote -H "Content-Type: application/json" -d @body.json
```

Response: 200

### `GET /v1/benchmarks/{suiteId}`

**Read a suite with its cases and every replay's comparison matrix.** (Benchmarks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl $FACTORIFY_URL/v1/benchmarks/{suiteId}
```

Response: 200

### `DELETE /v1/benchmarks/{suiteId}`

**Delete a suite with its cases and replays. Answers 404 with ok false when there is no such suite.** (Benchmarks, auth: `tailscale-operator`)

For operators: needs the operator token when the control plane has one.


```bash
curl -X DELETE $FACTORIFY_URL/v1/benchmarks/{suiteId}
```

Response: 200

## Effect Runtime Schemas (Draft 2020-12 JSON Schema)

### `WorkerRegisterInput`

```json
{
  "type": "object",
  "properties": {
    "workerId": {
      "type": "string"
    },
    "hostSlug": {
      "type": "string"
    },
    "name": {
      "type": "string"
    },
    "capabilities": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "maxConcurrency": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "version": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "workflows": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        {
          "type": "null"
        }
      ]
    },
    "refresh": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "workerId",
    "hostSlug",
    "name",
    "capabilities"
  ],
  "additionalProperties": true
}
```

### `WorkerHeartbeatInput`

```json
{
  "type": "object",
  "properties": {
    "inFlight": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "cwnd": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "rttEwmaMs": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "ramFreeGb": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "swapUsedMb": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "diskFreeGb": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "load": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "queues": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "name": {
                    "type": "string"
                  },
                  "resource": {
                    "type": "string",
                    "enum": [
                      "gpu",
                      "general",
                      "provider"
                    ]
                  },
                  "limit": {
                    "anyOf": [
                      {
                        "type": "number"
                      },
                      {
                        "type": "string",
                        "enum": [
                          "Infinity",
                          "-Infinity",
                          "NaN"
                        ]
                      }
                    ]
                  },
                  "slots": {
                    "anyOf": [
                      {
                        "type": "number"
                      },
                      {
                        "type": "string",
                        "enum": [
                          "Infinity",
                          "-Infinity",
                          "NaN"
                        ]
                      }
                    ]
                  },
                  "running": {
                    "anyOf": [
                      {
                        "type": "number"
                      },
                      {
                        "type": "string",
                        "enum": [
                          "Infinity",
                          "-Infinity",
                          "NaN"
                        ]
                      }
                    ]
                  },
                  "waiting": {
                    "anyOf": [
                      {
                        "type": "number"
                      },
                      {
                        "type": "string",
                        "enum": [
                          "Infinity",
                          "-Infinity",
                          "NaN"
                        ]
                      }
                    ]
                  }
                },
                "required": [
                  "name",
                  "resource",
                  "limit",
                  "slots",
                  "running",
                  "waiting"
                ],
                "additionalProperties": true
              }
            },
            "cpuBusy": {
              "anyOf": [
                {
                  "type": "number"
                },
                {
                  "type": "string",
                  "enum": [
                    "Infinity",
                    "-Infinity",
                    "NaN"
                  ]
                }
              ]
            },
            "gpuBusy": {
              "anyOf": [
                {
                  "type": "number"
                },
                {
                  "type": "string",
                  "enum": [
                    "Infinity",
                    "-Infinity",
                    "NaN"
                  ]
                },
                {
                  "type": "null"
                }
              ]
            },
            "gpuMemoryFull": {
              "anyOf": [
                {
                  "type": "number"
                },
                {
                  "type": "string",
                  "enum": [
                    "Infinity",
                    "-Infinity",
                    "NaN"
                  ]
                },
                {
                  "type": "null"
                }
              ]
            },
            "gpuMemoryTotalGb": {
              "anyOf": [
                {
                  "type": "number"
                },
                {
                  "type": "string",
                  "enum": [
                    "Infinity",
                    "-Infinity",
                    "NaN"
                  ]
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "required": [
            "queues",
            "cpuBusy"
          ],
          "additionalProperties": true
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "inFlight"
  ],
  "additionalProperties": true
}
```

### `WorkerRenewLeaseInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "leaseTtlSec": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "runId",
    "attempt"
  ],
  "additionalProperties": true
}
```

### `WorkerClaimInput`

```json
{
  "type": "object",
  "properties": {
    "available": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "additionalProperties": true
}
```

### `WorkerCompleteInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "stageId": {
      "type": "string"
    },
    "ok": {
      "type": "boolean"
    },
    "durationMs": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "outputJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "errorSignature": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "errorMessage": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "retryable": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    },
    "costMillicents": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "providerId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "artifactUri": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "artifactSha256": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "artifactMimeType": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "artifactBytes": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "rubricScore0to100": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "blockerCount": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "sessionId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "runId",
    "attempt",
    "stageId",
    "ok",
    "durationMs"
  ],
  "additionalProperties": true
}
```

### `QueueCreateInput`

```json
{
  "type": "object",
  "properties": {
    "id": {
      "type": "string"
    },
    "kind": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "intake",
            "resource"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "maxConcurrency": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "priorityPolicy": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "fifo",
            "priority",
            "deadline"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "spendCapMillicents": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "id"
  ],
  "additionalProperties": true
}
```

### `QueuePushBody`

```json
{
  "type": "object",
  "properties": {
    "factoryId": {
      "type": "string"
    },
    "armId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "priority": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "high",
            "normal",
            "low"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "executionTimeoutSec": {
      "anyOf": [
        {
          "type": "integer",
          "maximum": 9007199254740991,
          "exclusiveMinimum": 0
        },
        {
          "type": "null"
        }
      ]
    },
    "items": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "runId": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ]
          },
          "title": {
            "type": "string"
          },
          "payloadJson": {
            "type": "string"
          }
        },
        "required": [
          "title",
          "payloadJson"
        ],
        "additionalProperties": true
      }
    }
  },
  "required": [
    "factoryId",
    "items"
  ],
  "additionalProperties": true
}
```

### `ChildWorkflowSpawnInput`

```json
{
  "type": "object",
  "properties": {
    "parentStageId": {
      "type": "string"
    },
    "factoryId": {
      "type": "string"
    },
    "queueId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "armId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "priority": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "high",
            "normal",
            "low"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "runId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "title": {
      "type": "string"
    },
    "payloadJson": {
      "type": "string"
    },
    "allowDuplicate": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    },
    "parentClosePolicy": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "terminate",
            "request_cancel",
            "abandon"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "executionTimeoutSec": {
      "anyOf": [
        {
          "type": "integer",
          "maximum": 9007199254740991,
          "exclusiveMinimum": 0
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "parentStageId",
    "factoryId",
    "title",
    "payloadJson"
  ],
  "additionalProperties": true
}
```

### `RunActivityUpsertInput`

```json
{
  "type": "object",
  "properties": {
    "activityId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "stageId": {
      "type": "string"
    },
    "activityName": {
      "type": "string"
    },
    "activityKind": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "activity",
            "agent",
            "child_workflow",
            "approval",
            "timer"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "attempt": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "status": {
      "type": "string",
      "enum": [
        "scheduled",
        "running",
        "completed",
        "failed",
        "cancelled",
        "timed_out"
      ]
    },
    "workerId": {
      "type": "string"
    },
    "sessionId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "childRunId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "idempotencyKey": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "scheduledAt": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "startedAt": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "completedAt": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "durationMs": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "inputJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "outputJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "failureJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "costMillicents": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "stageId",
    "activityName",
    "attempt",
    "status",
    "workerId"
  ],
  "additionalProperties": true
}
```

### `AgentMessageCreateInput`

```json
{
  "type": "object",
  "properties": {
    "sessionId": {
      "type": "string"
    },
    "stageId": {
      "type": "string"
    },
    "role": {
      "type": "string",
      "enum": [
        "user",
        "assistant",
        "system",
        "tool"
      ]
    },
    "mode": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "normal",
            "resume",
            "fork"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "contentText": {
      "type": "string"
    },
    "attachmentIds": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        {
          "type": "null"
        }
      ]
    },
    "metadataJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "sessionId",
    "stageId",
    "role",
    "contentText"
  ],
  "additionalProperties": true
}
```

### `AgentStreamItemUpsertInput`

```json
{
  "type": "object",
  "properties": {
    "itemId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "sessionId": {
      "type": "string"
    },
    "stageId": {
      "type": "string"
    },
    "protocol": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "claude-agent-rpc",
            "codex-app-server",
            "agy-stream-json",
            "pi-rpc",
            "cursor-acp",
            "kiro-acp",
            "opencode-acp",
            "t3-mcp",
            "openai-compat",
            "acp"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "turnIndex": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "itemType": {
      "type": "string",
      "enum": [
        "reasoning",
        "command_execution",
        "file_change",
        "mcp_tool_call",
        "dynamic_tool_call",
        "collab_agent_tool_call",
        "web_search",
        "image_view",
        "message_delta",
        "approval_request",
        "context_compaction",
        "token_usage"
      ]
    },
    "status": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "inProgress",
            "completed",
            "failed",
            "declined"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "title": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "detailText": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "appendDelta": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    },
    "payloadJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "durationMs": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "usedTokens": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "maxTokens": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "cachedTokens": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "reasoningTokens": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "sessionId",
    "stageId",
    "itemType"
  ],
  "additionalProperties": true
}
```

### `SessionCompactInput`

```json
{
  "type": "object",
  "properties": {
    "sessionId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "stageId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "keepRecentTurns": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "summaryNote": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "additionalProperties": true
}
```

### `ProviderQuotaUpsertInput`

```json
{
  "type": "object",
  "properties": {
    "providerId": {
      "type": "string"
    },
    "weeklyRemainingPct": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "windowRemainingPct": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "weeklyResetAt": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "reserveFloorPct": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "providerId",
    "weeklyRemainingPct"
  ],
  "additionalProperties": true
}
```

### `TopicProposalInput`

```json
{
  "type": "object",
  "properties": {
    "factoryId": {
      "type": "string"
    },
    "armId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "topics": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "title": {
            "type": "string"
          },
          "payloadJson": {
            "type": "string"
          }
        },
        "required": [
          "title",
          "payloadJson"
        ],
        "additionalProperties": true
      }
    }
  },
  "required": [
    "factoryId",
    "topics"
  ],
  "additionalProperties": true
}
```

### `RunResumeInput`

```json
{
  "type": "object",
  "properties": {
    "fromStage": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "invalidateDownstream": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    },
    "note": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "mode": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "resume",
            "fork"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "prompt": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "attachmentIds": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        {
          "type": "null"
        }
      ]
    },
    "sessionId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "forkFromTurn": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "protocol": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "claude-agent-rpc",
            "codex-app-server",
            "agy-stream-json",
            "pi-rpc",
            "cursor-acp",
            "kiro-acp",
            "opencode-acp",
            "t3-mcp",
            "openai-compat",
            "acp"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "providerId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "additionalProperties": true
}
```

### `RunControlInput`

```json
{
  "type": "object",
  "properties": {
    "actor": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "reason": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "additionalProperties": true
}
```

### `ApprovalResolveInput`

```json
{
  "type": "object",
  "properties": {
    "decision": {
      "type": "string",
      "enum": [
        "approved",
        "rejected",
        "rewind"
      ]
    },
    "reviewer": {
      "type": "string"
    },
    "note": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "rewindToStage": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "verdictActionId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "tags": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        {
          "type": "null"
        }
      ]
    },
    "criterionOverridesJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "decision",
    "reviewer"
  ],
  "additionalProperties": true
}
```

### `AnnotationCreateInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "factoryId": {
      "type": "string"
    },
    "verdict": {
      "type": "string",
      "enum": [
        "good",
        "bad",
        "rewind"
      ]
    },
    "reviewer": {
      "type": "string"
    },
    "note": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "tags": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        {
          "type": "null"
        }
      ]
    },
    "criterionOverridesJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "aiPassed": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "runId",
    "factoryId",
    "verdict",
    "reviewer"
  ],
  "additionalProperties": true
}
```

### `AnnotationViewConfig`

```json
{
  "type": "object",
  "properties": {
    "id": {
      "type": "string"
    },
    "factoryId": {
      "type": "string"
    },
    "presetName": {
      "type": "string"
    },
    "tableColumns": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "defaultFilters": {
      "type": "object",
      "properties": {
        "unannotatedOnly": {
          "type": "boolean"
        },
        "status": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "onlyDisagreements": {
          "anyOf": [
            {
              "type": "boolean"
            },
            {
              "type": "null"
            }
          ]
        }
      },
      "required": [
        "unannotatedOnly"
      ],
      "additionalProperties": true
    },
    "viewerPanels": {
      "type": "array",
      "items": {
        "type": "string",
        "enum": [
          "primary-output",
          "timeline-ast",
          "contact-sheet",
          "rubric-ai-evidence",
          "agent-thread",
          "run-manifest",
          "lagged-metrics"
        ]
      }
    },
    "verdictActions": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "label": {
            "type": "string"
          },
          "hotkey": {
            "type": "string"
          },
          "tone": {
            "type": "string",
            "enum": [
              "positive",
              "negative",
              "warning",
              "neutral"
            ]
          },
          "workflowDecision": {
            "type": "string",
            "enum": [
              "approved",
              "rejected",
              "rewind"
            ]
          },
          "rewindToStage": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ]
          }
        },
        "required": [
          "id",
          "label",
          "hotkey",
          "tone",
          "workflowDecision"
        ],
        "additionalProperties": true
      }
    },
    "visibleCriterionIds": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "quickTags": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "autoPlay": {
      "type": "boolean"
    },
    "autoAdvance": {
      "type": "boolean"
    },
    "mobileCompactMode": {
      "type": "boolean"
    }
  },
  "required": [
    "id",
    "factoryId",
    "presetName",
    "tableColumns",
    "defaultFilters",
    "viewerPanels",
    "verdictActions",
    "visibleCriterionIds",
    "quickTags",
    "autoPlay",
    "autoAdvance",
    "mobileCompactMode"
  ],
  "additionalProperties": true
}
```

### `SessionUpsertInput`

```json
{
  "type": "object",
  "properties": {
    "sessionId": {
      "type": "string"
    },
    "runId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "stageId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "protocol": {
      "type": "string",
      "enum": [
        "claude-agent-rpc",
        "codex-app-server",
        "agy-stream-json",
        "pi-rpc",
        "cursor-acp",
        "kiro-acp",
        "opencode-acp",
        "t3-mcp",
        "openai-compat",
        "acp"
      ]
    },
    "providerId": {
      "type": "string"
    },
    "nativeSessionId": {
      "type": "string"
    },
    "workspacePath": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "parentSessionId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "forkedFromTurn": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "status": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "active",
            "paused",
            "completed",
            "failed"
          ]
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "sessionId",
    "protocol",
    "providerId",
    "nativeSessionId"
  ],
  "additionalProperties": true
}
```

### `MetricIngestInput`

```json
{
  "type": "object",
  "properties": {
    "metricKey": {
      "type": "string"
    },
    "value": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "unit": {
      "type": "string",
      "enum": [
        "count",
        "ratio",
        "percent",
        "seconds",
        "currency",
        "score"
      ]
    },
    "source": {
      "type": "string",
      "enum": [
        "manual",
        "export",
        "webhook",
        "api",
        "website",
        "connector"
      ]
    },
    "observedAt": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "lagHours": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "tagsJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "metricKey",
    "value",
    "unit",
    "source"
  ],
  "additionalProperties": true
}
```

### `GepaTriggerInput`

```json
{
  "type": "object",
  "properties": {
    "factoryId": {
      "type": "string"
    },
    "parentArmId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "agent": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "factoryId"
  ],
  "additionalProperties": true
}
```

### `BanditSelectInput`

```json
{
  "type": "object",
  "properties": {
    "factoryId": {
      "type": "string"
    },
    "minShareFloor": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "seed": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "pacingEnabled": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "factoryId"
  ],
  "additionalProperties": true
}
```

### `BanditDecayInput`

```json
{
  "type": "object",
  "properties": {
    "factoryId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "decayFactor": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "additionalProperties": true
}
```

### `BanditArmStatusInput`

```json
{
  "type": "object",
  "properties": {
    "status": {
      "type": "string",
      "enum": [
        "active",
        "candidate",
        "retired"
      ]
    }
  },
  "required": [
    "status"
  ],
  "additionalProperties": true
}
```

### `EnrichmentUpsertInput`

```json
{
  "type": "object",
  "properties": {
    "enricherId": {
      "type": "string"
    },
    "schemaVersion": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "artifactSha256": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "transcriptText": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "tags": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        {
          "type": "null"
        }
      ]
    },
    "itemsJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "featuresJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "embeddingModel": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "embeddingVector": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "anyOf": [
              {
                "type": "number"
              },
              {
                "type": "string",
                "enum": [
                  "Infinity",
                  "-Infinity",
                  "NaN"
                ]
              }
            ]
          }
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "enricherId"
  ],
  "additionalProperties": true
}
```

### `FunnelEvalInput`

```json
{
  "type": "object",
  "properties": {
    "funnel": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string"
        },
        "name": {
          "type": "string"
        },
        "entryMetricKey": {
          "type": "string"
        },
        "steps": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "stageId": {
                "type": "string"
              },
              "metricKey": {
                "type": "string"
              },
              "label": {
                "type": "string"
              }
            },
            "required": [
              "stageId",
              "metricKey",
              "label"
            ],
            "additionalProperties": true
          }
        }
      },
      "required": [
        "id",
        "name",
        "entryMetricKey",
        "steps"
      ],
      "additionalProperties": true
    },
    "metrics": {
      "type": "object",
      "additionalProperties": {
        "anyOf": [
          {
            "type": "number"
          },
          {
            "type": "string",
            "enum": [
              "Infinity",
              "-Infinity",
              "NaN"
            ]
          }
        ]
      }
    }
  },
  "required": [
    "funnel",
    "metrics"
  ],
  "additionalProperties": true
}
```

### `SimilarityQueryInput`

```json
{
  "type": "object",
  "properties": {
    "embeddingVector": {
      "type": "array",
      "items": {
        "anyOf": [
          {
            "type": "number"
          },
          {
            "type": "string",
            "enum": [
              "Infinity",
              "-Infinity",
              "NaN"
            ]
          }
        ]
      }
    },
    "embeddingModel": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "threshold": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "limit": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "excludeRunId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "embeddingVector"
  ],
  "additionalProperties": true
}
```

### `FactoryEventEnvelope`

```json
{
  "type": "object",
  "properties": {
    "eventId": {
      "type": "string"
    },
    "schemaVersion": {
      "type": "string",
      "enum": [
        "1.0.0"
      ]
    },
    "eventType": {
      "type": "string",
      "enum": [
        "run_created",
        "run_claimed",
        "run_stage_started",
        "run_stage_completed",
        "run_resumed",
        "run_passed",
        "run_failed",
        "run_rejected",
        "run_dead_lettered",
        "run_transitioned",
        "run_reset",
        "run_cancel_requested",
        "run_cancelled",
        "run_terminated",
        "run_timed_out",
        "run_enriched",
        "approval_requested",
        "approval_resolved",
        "annotation_recorded",
        "annotation_view_updated",
        "metric_recorded",
        "worker_booted",
        "worker_registered",
        "worker_heartbeat",
        "worker_lease_renewed",
        "worker_lease_lost",
        "worker_drained",
        "worker_deregistered",
        "worker_reclaimed",
        "worker_complete_retried",
        "stage_assets_verified",
        "stage_assets_failed",
        "media_generated",
        "artifact_uploaded_r2",
        "intermediate_evicted",
        "queue_batch_pushed",
        "queue_paused",
        "queue_resumed",
        "queue_draining",
        "queue_limit_changed",
        "andon_triggered",
        "session_upserted",
        "gepa_candidate_created",
        "gepa_candidate_refused",
        "gepa_proposal_skipped",
        "bandit_arm_selected",
        "bandit_arm_created",
        "bandit_drift_decayed",
        "bandit_arm_status_changed",
        "backup_completed",
        "ui_page_viewed",
        "ui_verdict_clicked",
        "ui_dag_node_selected",
        "ui_layout_customized",
        "queue_created",
        "child_workflow_started",
        "child_workflow_completed",
        "child_workflow_failed",
        "activity_scheduled",
        "activity_started",
        "activity_completed",
        "activity_failed",
        "attachment_uploaded",
        "agent_message_recorded",
        "session_forked",
        "session_compacted",
        "workflow_signal_waiting",
        "workflow_signal_sent",
        "workflow_signal_consumed",
        "schedule_created",
        "schedule_updated",
        "schedule_triggered",
        "schedule_skipped",
        "schedule_missed",
        "schedule_deleted",
        "agent_stream_item",
        "run_history_pruned",
        "local_files_moved",
        "run_attempt_closed"
      ]
    },
    "occurredAt": {
      "type": "string"
    },
    "source": {
      "type": "string",
      "enum": [
        "control-plane",
        "studio-worker",
        "cli",
        "workbench"
      ]
    },
    "actor": {
      "type": "string"
    },
    "traceId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "runId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "factoryId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "queueId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "stageId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "workerId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "sessionId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "payload": {
      "type": "object",
      "additionalProperties": {
        "anyOf": [
          {
            "type": "string"
          },
          {
            "type": "number"
          },
          {
            "type": "string",
            "enum": [
              "Infinity",
              "-Infinity",
              "NaN"
            ]
          },
          {
            "type": "boolean"
          },
          {
            "type": "null"
          }
        ]
      }
    }
  },
  "required": [
    "eventId",
    "schemaVersion",
    "eventType",
    "occurredAt",
    "source",
    "actor",
    "payload"
  ],
  "additionalProperties": true
}
```

### `SendWorkflowSignalInput`

```json
{
  "type": "object",
  "properties": {
    "signalName": {
      "type": "string"
    },
    "payloadJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "sender": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "note": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "stageId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "wakeRun": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    },
    "requestId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "signalName"
  ]
}
```

### `AwaitWorkflowSignalInput`

```json
{
  "type": "object",
  "properties": {
    "signalName": {
      "type": "string"
    },
    "workerId": {
      "type": "string"
    },
    "attempt": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "stageId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "signalName",
    "workerId",
    "attempt"
  ]
}
```

### `ScheduleCreateInput`

```json
{
  "type": "object",
  "properties": {
    "id": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "name": {
      "type": "string"
    },
    "factoryId": {
      "type": "string"
    },
    "queueId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "armId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "cronExpr": {
      "type": "string"
    },
    "timezone": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "status": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "active",
            "paused"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "overlapPolicy": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "skip",
            "allow",
            "buffer_one",
            "cancel_other"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "batchSize": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "priority": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "high",
            "normal",
            "low"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "payloadJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "name",
    "factoryId",
    "cronExpr"
  ]
}
```

### `ScheduleUpdateInput`

```json
{
  "type": "object",
  "properties": {
    "name": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "factoryId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "queueId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "armId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "cronExpr": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "timezone": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "status": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "active",
            "paused"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "overlapPolicy": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "skip",
            "allow",
            "buffer_one",
            "cancel_other"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "batchSize": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "priority": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "high",
            "normal",
            "low"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "payloadJson": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": []
}
```

### `BanditArmCreateInput`

```json
{
  "type": "object",
  "properties": {
    "factoryId": {
      "type": "string"
    },
    "slug": {
      "type": "string"
    },
    "role": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "baseline",
            "gepa",
            "mipro",
            "explore",
            "custom"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "status": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "active",
            "candidate"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "parentArmId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "optimizer": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "configJson": {
      "type": "string"
    }
  },
  "required": [
    "factoryId",
    "slug",
    "configJson"
  ]
}
```

### `WorkflowDetailViewConfig`

```json
{
  "type": "object",
  "properties": {
    "defaultTab": {
      "type": "string",
      "enum": [
        "compact",
        "timeline",
        "history",
        "dag"
      ]
    },
    "visibleTabs": {
      "type": "array",
      "items": {
        "type": "string",
        "enum": [
          "compact",
          "timeline",
          "history",
          "dag"
        ]
      }
    },
    "sections": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "enum": [
              "summary",
              "input_results",
              "relationships",
              "pending_activities",
              "custom_panels",
              "history_tabs"
            ]
          },
          "enabled": {
            "type": "boolean"
          },
          "defaultExpanded": {
            "type": "boolean"
          }
        },
        "required": [
          "id",
          "enabled",
          "defaultExpanded"
        ],
        "additionalProperties": true
      }
    },
    "actions": {
      "type": "object",
      "properties": {
        "sendSignal": {
          "type": "boolean"
        },
        "agentThread": {
          "type": "boolean"
        },
        "annotate": {
          "type": "boolean"
        },
        "spawnSubWorkflow": {
          "type": "boolean"
        },
        "resumeFromStage": {
          "type": "boolean"
        }
      },
      "required": [
        "sendSignal",
        "agentThread",
        "annotate",
        "spawnSubWorkflow",
        "resumeFromStage"
      ],
      "additionalProperties": true
    },
    "customMetadataFields": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "key": {
            "type": "string"
          },
          "label": {
            "type": "string"
          },
          "jsonPath": {
            "type": "string"
          }
        },
        "required": [
          "key",
          "label",
          "jsonPath"
        ],
        "additionalProperties": true
      }
    },
    "customPanels": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "title": {
            "type": "string"
          },
          "source": {
            "type": "string",
            "enum": [
              "manifest",
              "enrichment",
              "metrics"
            ]
          },
          "jsonPath": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ]
          },
          "kind": {
            "type": "string",
            "enum": [
              "kv",
              "json"
            ]
          }
        },
        "required": [
          "id",
          "title",
          "source",
          "kind"
        ],
        "additionalProperties": true
      }
    }
  },
  "required": [
    "defaultTab",
    "visibleTabs",
    "sections",
    "actions",
    "customMetadataFields",
    "customPanels"
  ]
}
```

### `ServiceAccountsCreateInput`

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string"
    },
    "role": {
      "type": "string",
      "enum": [
        "operator",
        "worker"
      ]
    }
  },
  "required": [
    "name",
    "role"
  ]
}
```

### `WorkersOpenRunInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "type": "integer",
      "minimum": -9007199254740991,
      "maximum": 9007199254740991
    }
  },
  "required": [
    "runId",
    "attempt"
  ]
}
```

### `WorkersStartStepInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "type": "integer",
      "minimum": -9007199254740991,
      "maximum": 9007199254740991
    },
    "name": {
      "type": "string"
    },
    "kind": {
      "type": "string",
      "enum": [
        "step",
        "eval"
      ]
    }
  },
  "required": [
    "runId",
    "attempt",
    "name",
    "kind"
  ]
}
```

### `WorkersFinishStepInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "type": "integer",
      "minimum": -9007199254740991,
      "maximum": 9007199254740991
    },
    "name": {
      "type": "string"
    },
    "kind": {
      "type": "string",
      "enum": [
        "step",
        "eval"
      ]
    },
    "outcome": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "ok": {
              "type": "boolean",
              "enum": [
                true
              ]
            },
            "value": {}
          },
          "required": [
            "ok",
            "value"
          ],
          "additionalProperties": true
        },
        {
          "type": "object",
          "properties": {
            "ok": {
              "type": "boolean",
              "enum": [
                false
              ]
            },
            "error": {
              "type": "object",
              "properties": {
                "signature": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                }
              },
              "required": [
                "signature",
                "message"
              ],
              "additionalProperties": true
            }
          },
          "required": [
            "ok",
            "error"
          ],
          "additionalProperties": true
        }
      ]
    },
    "retryable": {
      "anyOf": [
        {
          "type": "boolean"
        },
        {
          "type": "null"
        }
      ]
    },
    "durationMs": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "costMillicents": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "providerId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "sessionId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "agents": {
      "anyOf": [
        {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "agent": {
                "type": "string"
              },
              "instanceId": {
                "type": "string"
              },
              "model": {
                "type": "string"
              },
              "reasoning": {
                "type": "string",
                "enum": [
                  "none",
                  "minimal",
                  "low",
                  "medium",
                  "high",
                  "xhigh",
                  "max"
                ]
              },
              "options": {
                "type": "object",
                "additionalProperties": {
                  "anyOf": [
                    {
                      "type": "string"
                    },
                    {
                      "type": "boolean"
                    }
                  ]
                }
              },
              "tools": {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            },
            "required": [
              "instanceId"
            ],
            "additionalProperties": true
          }
        },
        {
          "type": "null"
        }
      ]
    },
    "artifact": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "uri": {
              "type": "string"
            },
            "sha256": {
              "type": "string"
            },
            "mimeType": {
              "type": "string"
            },
            "bytes": {
              "anyOf": [
                {
                  "type": "number"
                },
                {
                  "type": "string",
                  "enum": [
                    "Infinity",
                    "-Infinity",
                    "NaN"
                  ]
                }
              ]
            }
          },
          "required": [
            "uri",
            "sha256",
            "mimeType",
            "bytes"
          ],
          "additionalProperties": true
        },
        {
          "type": "null"
        }
      ]
    },
    "score": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "blockers": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "runId",
    "attempt",
    "name",
    "kind",
    "outcome",
    "durationMs"
  ]
}
```

### `WorkersStopStepInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "type": "integer",
      "minimum": -9007199254740991,
      "maximum": 9007199254740991
    },
    "name": {
      "type": "string"
    },
    "costMillicents": {
      "anyOf": [
        {
          "type": "number"
        },
        {
          "type": "string",
          "enum": [
            "Infinity",
            "-Infinity",
            "NaN"
          ]
        }
      ]
    },
    "providerId": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "runId",
    "attempt",
    "name",
    "costMillicents"
  ]
}
```

### `WorkersAskWaitInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "type": "integer",
      "minimum": -9007199254740991,
      "maximum": 9007199254740991
    },
    "wait": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "enum": [
                "review"
              ]
            },
            "name": {
              "type": "string"
            },
            "rewindTo": {
              "anyOf": [
                {
                  "type": "string"
                },
                {
                  "type": "null"
                }
              ]
            },
            "show": {
              "anyOf": [
                {},
                {
                  "type": "null"
                }
              ]
            }
          },
          "required": [
            "kind",
            "name"
          ],
          "additionalProperties": true
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "enum": [
                "timer"
              ]
            },
            "name": {
              "type": "string"
            },
            "durationMs": {
              "anyOf": [
                {
                  "type": "number"
                },
                {
                  "type": "string",
                  "enum": [
                    "Infinity",
                    "-Infinity",
                    "NaN"
                  ]
                }
              ]
            }
          },
          "required": [
            "kind",
            "name",
            "durationMs"
          ],
          "additionalProperties": true
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "enum": [
                "signal"
              ]
            },
            "name": {
              "type": "string"
            }
          },
          "required": [
            "kind",
            "name"
          ],
          "additionalProperties": true
        },
        {
          "type": "object",
          "properties": {
            "kind": {
              "type": "string",
              "enum": [
                "child"
              ]
            },
            "name": {
              "type": "string"
            },
            "factoryId": {
              "type": "string"
            },
            "title": {
              "type": "string"
            },
            "input": {},
            "armId": {
              "anyOf": [
                {
                  "type": "string"
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "required": [
            "kind",
            "name",
            "factoryId",
            "title",
            "input"
          ],
          "additionalProperties": true
        }
      ]
    }
  },
  "required": [
    "runId",
    "attempt",
    "wait"
  ]
}
```

### `WorkersLeaveRunInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "type": "integer",
      "minimum": -9007199254740991,
      "maximum": 9007199254740991
    },
    "because": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "reason": {
              "type": "string",
              "enum": [
                "waiting"
              ]
            },
            "names": {
              "type": "array",
              "items": {
                "type": "string"
              }
            }
          },
          "required": [
            "reason",
            "names"
          ],
          "additionalProperties": true
        },
        {
          "type": "object",
          "properties": {
            "reason": {
              "type": "string",
              "enum": [
                "elsewhere"
              ]
            },
            "step": {
              "type": "string"
            },
            "needs": {
              "type": "array",
              "items": {
                "type": "string"
              }
            }
          },
          "required": [
            "reason",
            "step",
            "needs"
          ],
          "additionalProperties": true
        },
        {
          "type": "object",
          "properties": {
            "reason": {
              "type": "string",
              "enum": [
                "retry"
              ]
            },
            "step": {
              "type": "string"
            },
            "error": {
              "type": "object",
              "properties": {
                "signature": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                }
              },
              "required": [
                "signature",
                "message"
              ],
              "additionalProperties": true
            }
          },
          "required": [
            "reason",
            "step",
            "error"
          ],
          "additionalProperties": true
        }
      ]
    }
  },
  "required": [
    "runId",
    "attempt",
    "because"
  ]
}
```

### `WorkersFinishRunInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    },
    "attempt": {
      "type": "integer",
      "minimum": -9007199254740991,
      "maximum": 9007199254740991
    },
    "outcome": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "ok": {
              "type": "boolean",
              "enum": [
                true
              ]
            },
            "value": {}
          },
          "required": [
            "ok",
            "value"
          ],
          "additionalProperties": true
        },
        {
          "type": "object",
          "properties": {
            "ok": {
              "type": "boolean",
              "enum": [
                false
              ]
            },
            "error": {
              "type": "object",
              "properties": {
                "signature": {
                  "type": "string"
                },
                "message": {
                  "type": "string"
                }
              },
              "required": [
                "signature",
                "message"
              ],
              "additionalProperties": true
            }
          },
          "required": [
            "ok",
            "error"
          ],
          "additionalProperties": true
        }
      ]
    },
    "artifact": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "uri": {
              "type": "string"
            },
            "sha256": {
              "type": "string"
            },
            "mimeType": {
              "type": "string"
            },
            "bytes": {
              "anyOf": [
                {
                  "type": "number"
                },
                {
                  "type": "string",
                  "enum": [
                    "Infinity",
                    "-Infinity",
                    "NaN"
                  ]
                }
              ]
            }
          },
          "required": [
            "uri",
            "sha256",
            "mimeType",
            "bytes"
          ],
          "additionalProperties": true
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "runId",
    "attempt",
    "outcome"
  ]
}
```

### `ProvidersResolveCredentialsInput`

```json
{
  "type": "object",
  "properties": {
    "providerId": {
      "type": "string"
    }
  },
  "required": [
    "providerId"
  ]
}
```

### `ProvidersPollOAuthInput`

```json
{
  "type": "object",
  "properties": {
    "workerId": {
      "type": "string"
    }
  },
  "required": [
    "workerId"
  ]
}
```

### `ProvidersReportOAuthInput`

```json
{
  "type": "object",
  "properties": {
    "flowId": {
      "type": "string"
    },
    "status": {
      "type": "string",
      "enum": [
        "pending",
        "awaiting_url",
        "awaiting_code",
        "authenticated",
        "failed",
        "cancelled"
      ]
    },
    "signInUrl": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "userCode": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "detailMessage": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "providerStatuses": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "providerId": {
            "type": "string"
          },
          "oauthStatus": {
            "type": "string",
            "enum": [
              "unknown",
              "authenticated",
              "unauthenticated",
              "pending"
            ]
          },
          "oauthAccount": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "null"
              }
            ]
          }
        },
        "required": [
          "providerId",
          "oauthStatus"
        ],
        "additionalProperties": true
      }
    },
    "workerId": {
      "type": "string"
    },
    "providerModels": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "providerId": {
            "type": "string"
          },
          "models": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "id": {
                  "type": "string"
                },
                "label": {
                  "type": "string"
                },
                "aliases": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                },
                "isDefault": {
                  "type": "boolean"
                },
                "options": {
                  "type": "array",
                  "items": {
                    "anyOf": [
                      {
                        "type": "object",
                        "properties": {
                          "id": {
                            "type": "string"
                          },
                          "label": {
                            "type": "string"
                          },
                          "description": {
                            "type": "string"
                          },
                          "type": {
                            "type": "string",
                            "enum": [
                              "select"
                            ]
                          },
                          "options": {
                            "type": "array",
                            "items": {
                              "type": "object",
                              "properties": {
                                "id": {
                                  "type": "string"
                                },
                                "label": {
                                  "type": "string"
                                },
                                "description": {
                                  "type": "string"
                                },
                                "isDefault": {
                                  "type": "boolean"
                                }
                              },
                              "required": [
                                "id",
                                "label"
                              ],
                              "additionalProperties": true
                            }
                          },
                          "role": {
                            "type": "string",
                            "enum": [
                              "reasoning"
                            ]
                          }
                        },
                        "required": [
                          "id",
                          "label",
                          "type",
                          "options"
                        ],
                        "additionalProperties": true
                      },
                      {
                        "type": "object",
                        "properties": {
                          "id": {
                            "type": "string"
                          },
                          "label": {
                            "type": "string"
                          },
                          "description": {
                            "type": "string"
                          },
                          "type": {
                            "type": "string",
                            "enum": [
                              "boolean"
                            ]
                          },
                          "currentValue": {
                            "type": "boolean"
                          }
                        },
                        "required": [
                          "id",
                          "label",
                          "type"
                        ],
                        "additionalProperties": true
                      }
                    ]
                  }
                }
              },
              "required": [
                "id",
                "label"
              ],
              "additionalProperties": true
            }
          },
          "fallbackOptions": {
            "type": "array",
            "items": {
              "anyOf": [
                {
                  "type": "object",
                  "properties": {
                    "id": {
                      "type": "string"
                    },
                    "label": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    },
                    "type": {
                      "type": "string",
                      "enum": [
                        "select"
                      ]
                    },
                    "options": {
                      "type": "array",
                      "items": {
                        "type": "object",
                        "properties": {
                          "id": {
                            "type": "string"
                          },
                          "label": {
                            "type": "string"
                          },
                          "description": {
                            "type": "string"
                          },
                          "isDefault": {
                            "type": "boolean"
                          }
                        },
                        "required": [
                          "id",
                          "label"
                        ],
                        "additionalProperties": true
                      }
                    },
                    "role": {
                      "type": "string",
                      "enum": [
                        "reasoning"
                      ]
                    }
                  },
                  "required": [
                    "id",
                    "label",
                    "type",
                    "options"
                  ],
                  "additionalProperties": true
                },
                {
                  "type": "object",
                  "properties": {
                    "id": {
                      "type": "string"
                    },
                    "label": {
                      "type": "string"
                    },
                    "description": {
                      "type": "string"
                    },
                    "type": {
                      "type": "string",
                      "enum": [
                        "boolean"
                      ]
                    },
                    "currentValue": {
                      "type": "boolean"
                    }
                  },
                  "required": [
                    "id",
                    "label",
                    "type"
                  ],
                  "additionalProperties": true
                }
              ]
            }
          }
        },
        "required": [
          "providerId",
          "models",
          "fallbackOptions"
        ],
        "additionalProperties": true
      }
    }
  },
  "required": []
}
```

### `ProvidersCreateInput`

```json
{
  "type": "object",
  "properties": {
    "providerId": {
      "type": "string"
    },
    "displayName": {
      "type": "string"
    },
    "protocol": {
      "type": "string"
    },
    "authMode": {
      "type": "string",
      "enum": [
        "oauth",
        "api_key"
      ]
    },
    "apiKey": {
      "type": "string"
    },
    "binaryPath": {
      "type": "string"
    },
    "homePath": {
      "type": "string"
    },
    "baseUrl": {
      "type": "string"
    },
    "defaultModel": {
      "type": "string"
    }
  },
  "required": [
    "providerId",
    "displayName",
    "protocol"
  ]
}
```

### `ProvidersStartOAuthInput`

```json
{
  "type": "object",
  "properties": {
    "authMethod": {
      "type": "string"
    }
  },
  "required": []
}
```

### `ProvidersSubmitOAuthCodeInput`

```json
{
  "type": "object",
  "properties": {
    "code": {
      "type": "string"
    }
  },
  "required": [
    "code"
  ]
}
```

### `ProvidersUpdateInput`

```json
{
  "type": "object",
  "properties": {
    "displayName": {
      "type": "string"
    },
    "enabled": {
      "type": "boolean"
    },
    "authMode": {
      "type": "string",
      "enum": [
        "oauth",
        "api_key"
      ]
    },
    "apiKey": {
      "type": "string"
    },
    "binaryPath": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "homePath": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "baseUrl": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    },
    "defaultModel": {
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": []
}
```

### `WebhooksCreateInput`

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string"
    },
    "factoryId": {
      "type": "string"
    },
    "queueId": {
      "type": "string"
    },
    "armId": {
      "type": "string"
    },
    "signingSecret": {
      "type": "string"
    },
    "signatureHeader": {
      "type": "string"
    },
    "idempotencyHeader": {
      "type": "string"
    },
    "filterRules": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string"
          },
          "op": {
            "type": "string",
            "enum": [
              "eq",
              "neq",
              "in",
              "contains",
              "exists"
            ]
          },
          "value": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "number"
              },
              {
                "type": "string",
                "enum": [
                  "Infinity",
                  "-Infinity",
                  "NaN"
                ]
              },
              {
                "type": "boolean"
              },
              {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            ]
          }
        },
        "required": [
          "path",
          "op"
        ],
        "additionalProperties": true
      }
    },
    "payloadMap": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "targetField": {
            "type": "string"
          },
          "sourcePath": {
            "type": "string"
          },
          "fallback": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "number"
              },
              {
                "type": "string",
                "enum": [
                  "Infinity",
                  "-Infinity",
                  "NaN"
                ]
              },
              {
                "type": "boolean"
              }
            ]
          }
        },
        "required": [
          "targetField",
          "sourcePath"
        ],
        "additionalProperties": true
      }
    }
  },
  "required": [
    "name",
    "factoryId"
  ]
}
```

### `WebhooksUpdateInput`

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string"
    },
    "enabled": {
      "type": "boolean"
    },
    "queueId": {
      "type": "string"
    },
    "armId": {
      "type": "string"
    },
    "filterRules": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string"
          },
          "op": {
            "type": "string",
            "enum": [
              "eq",
              "neq",
              "in",
              "contains",
              "exists"
            ]
          },
          "value": {
            "anyOf": [
              {
                "type": "string"
              },
              {
                "type": "number"
              },
              {
                "type": "string",
                "enum": [
                  "Infinity",
                  "-Infinity",
                  "NaN"
                ]
              },
              {
                "type": "boolean"
              },
              {
                "type": "array",
                "items": {
                  "type": "string"
                }
              }
            ]
          }
        },
        "required": [
          "path",
          "op"
        ],
        "additionalProperties": true
      }
    }
  },
  "required": []
}
```

### `BenchmarksCreateInput`

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string"
    },
    "factoryId": {
      "type": "string"
    },
    "description": {
      "type": "string"
    },
    "baselineArmId": {
      "type": "string"
    }
  },
  "required": [
    "name",
    "factoryId"
  ]
}
```

### `BenchmarksAddCaseInput`

```json
{
  "type": "object",
  "properties": {
    "runId": {
      "type": "string"
    }
  },
  "required": [
    "runId"
  ]
}
```

### `BenchmarksReplayInput`

```json
{
  "type": "object",
  "properties": {
    "armIds": {
      "type": "array",
      "items": {
        "type": "string"
      }
    }
  },
  "required": []
}
```

### `BenchmarksPromoteInput`

```json
{
  "type": "object",
  "properties": {
    "armId": {
      "type": "string"
    }
  },
  "required": [
    "armId"
  ]
}
```
