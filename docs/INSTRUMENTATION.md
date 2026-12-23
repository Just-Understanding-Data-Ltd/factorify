# Factorify Standardized Instrumentation Specification

> **Auto-synced from code (schemaVersion `1.0.0`):** Generated directly from `packages/domains/factory-runs/src/instrumentation-schema.ts` and enforced by `apps/control-plane/src/docs-sync.test.ts`.

## Architecture

- Every lifecycle transition of the control plane, a worker, the CLI and the workbench emits a schema-validated `FactoryEventEnvelope`.
- Events persist in the append-only SQLite `factory_events` table (guarded by `BEFORE UPDATE` / `BEFORE DELETE` immutability triggers) with composite keyset cursor indexes (`occurred_at DESC, event_id DESC`).
- Every event with a `runId` automatically carries a deterministic W3C 32-hex `traceId` matching `run_spans` and OTLP exports.
- Query live via `GET /v1/events/log?eventType=run_created&runId=...`, inspect the live Draft 2020-12 JSON Schema at `GET /v1/events/schema`, or ingest worker/UI events via `POST /v1/events/ingest`.

## FactoryEventEnvelope JSON Schema (Draft 2020-12)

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
        "signals_unused",
        "run_cancelled",
        "run_terminated",
        "run_timed_out",
        "run_enriched",
        "approval_requested",
        "approval_resolved",
        "annotation_recorded",
        "review_settings_updated",
        "annotation_view_updated",
        "metric_recorded",
        "external_ref_recorded",
        "worker_booted",
        "worker_registered",
        "worker_heartbeat",
        "worker_lease_renewed",
        "worker_lease_lost",
        "worker_drained",
        "worker_resumed",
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
        "workflow_signal_refused",
        "schedule_created",
        "schedule_updated",
        "schedule_triggered",
        "schedule_skipped",
        "schedule_missed",
        "schedule_deleted",
        "agent_stream_item",
        "run_history_pruned",
        "local_files_moved",
        "run_attempt_closed",
        "replay_diverged"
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
