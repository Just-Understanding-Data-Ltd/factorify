/** An example answer of each operation that does not declare its answer yet, by use case id, for the web page of the reference. Long answers are cut short. */
export const RESPONSE_EXAMPLES: Readonly<Record<string, string>> = {
  "schedules.list":
    '{"schedules":[{"id":"sch_1","name":"Morning Batch","cron_expr":"0 7 * * *","timezone":"Europe/London","status":"active","upcomingRuns":["2026-12-22T07:00:00.000Z"]}]}',
  "schedules.create": '{"ok":true,"schedule":{"id":"sch_1","status":"active","next_run_at":"2026-12-22T07:00:00.000Z"}}',
  "schedules.trigger": '{"ok":true,"outcome":"triggered","createdRunIds":["run_sched_1"]}',
  "schedules.update": '{"ok":true,"schedule":{"id":"sch_1","status":"paused"}}',
  "schedules.delete": '{"ok":true,"deleted":true,"scheduleId":"sch_1"}',
  "config.get":
    '{"config":{"spend":{"enforced":true,"perRunMaxMillicents":25000},"retry":{"maxAttempts":5}},"warnings":[{"line":7,"setting":"storage.r2_bucket","message":"storage.r2_bucket does nothing any more. Set R2_BUCKET in the environment instead."}]}',
  "metrics.runtime": '{"runtime":{"uptimeSec":120,"p95LatencyMs":4.2,"rssMb":58.4,"sqliteWalBytes":32768}}',
  "analytics.get":
    '{"statusCounts":[],"stageCounts":[],"scoreBuckets":[],"hourlyThroughput":[],"workerHistory":[],"eventCounts":[],"bucketCounts":{"human-approval":2,"unjudged":4,"in-flight":1,"queued":1,"paused":0,"passed":6,"all":10}}',
  "audit.list": '{"items":[],"hasMore":false,"nextCursor":null}',
  "spend.get":
    '{"summary":{"dailyUtcMillicents":1100,"totalMillicents":52300,"byProvider":[{"provider_id":"elevenlabs","cost_kind":"billed","total_millicents":52300}]},"caps":{"enforced":true,"perRunMaxMillicents":25000}}',
  "alerts.list": '{"alerts":[]}',
  "alerts.acknowledge": '{"ok":true,"id":"alrt_123"}',
  "factories.list": '{"factories":[{"id":"example-editorial","output_type":"text/markdown"}]}',
  "factories.getWorkflowView":
    '{"factoryId":"example-editorial","config":{"defaultTab":"compact","visibleTabs":["compact","timeline","history","dag"]}}',
  "factories.saveWorkflowView": '{"ok":true,"factoryId":"example-editorial","config":{"defaultTab":"dag"}}',
  "factories.resetWorkflowView": '{"ok":true,"factoryId":"example-editorial","config":{"defaultTab":"compact"}}',
  "bandits.list": '{"arms":[],"killAndSpawn":{"leaderArmId":null,"retireArmIds":[]},"metrics":[]}',
  "bandits.createArm": '{"ok":true,"arm":{"id":"arm_123","slug":"claude-high","status":"active"},"configHash":"a1b2c3d4e5f60708"}',
  "bandits.select": '{"ok":true,"selected":{"reason":"floor","draw":0.5}}',
  "bandits.decay": '{"ok":true,"updatedArms":4,"decayFactor":0.95}',
  "bandits.setArmStatus": '{"ok":true,"armId":"arm_123","status":"retired"}',
  "bandits.triggerGepa":
    '{"ok":true,"runId":"run_gepa_4f0c1d2e3a4b","factoryId":"example-editorial","parentArmId":"arm-example-baseline","agent":"writer","learntFromRuns":3,"notice":null}',
  "admin.health":
    '{"ok":true,"service":"factorify-control-plane","version":"0.1.0+154221e","pageBuilt":true,"onlineWorkers":1,"queues":3,"sseSubscribers":1}',
  "admin.backupDb": '{"ok":true,"integrityOk":true,"r2Key":"backups/sqlite/factorify.db","prunedCount":0}',
  "events.schema": '{"schema":{"type":"object","properties":{"eventType":{}}}}',
  "events.log": '{"events":[],"hasMore":false,"nextCursor":null,"countsByType":[]}',
  "events.ingest": '{"ok":true,"eventId":"evt_01"}',
  "workers.list":
    '{"workers":[{"worker_id":"worker-01","status":"online","cwnd":3,"load":{"queues":[{"name":"film","resource":"gpu","limit":1,"slots":2,"running":1,"waiting":2}],"cpuBusy":0.31,"gpuBusy":0.84,"gpuMemoryFull":0.62,"gpuMemoryTotalGb":24}}]}',
  "workers.register": '{"ok":true,"workerId":"worker-01"}',
  "workers.heartbeat": '{"ok":true}',
  "workers.renewLease": '{"ok":true,"renewed":true,"leaseTtlSec":120,"leaseExpiresAt":"2026-12-21T10:02:00.000Z","cancelRequested":false}',
  "workers.drain": '{"ok":true,"status":"draining"}',
  "workers.deregister": '{"ok":true,"deregistered":"worker-01","releasedRuns":0,"deadLetteredRuns":0,"cancelledRuns":0}',
  "workers.claim": '{"job":{"id":"run_abc123","factory_id":"example-editorial","current_stage":"draft"}}',
  "workers.complete": '{"ok":true,"status":"passed","andonTriggered":false}',
  "queues.list":
    '{"queues":[{"id":"default","status":"active","running":1,"limit":2,"adapting":true,"last_signal":"rate_limit","max_concurrency":4}]}',
  "queues.create": '{"ok":true,"queue":{"id":"video-render","spend_cap_millicents":null},"configSynced":true}',
  "queues.push": '{"ok":true,"enqueued":["run_abc123"],"skippedDuplicates":0,"duplicateRunIds":[]}',
  "queues.pushCsv": '{"ok":true,"enqueued":["run_abc123"],"skippedDuplicates":0,"duplicateRunIds":[]}',
  "queues.proposeTopics": '{"ok":true,"accepted":[{"runId":"run_123","title":"Unique Topic"}],"rejected":[]}',
  "queues.pause": '{"ok":true,"queueId":"default","status":"paused"}',
  "queues.resume": '{"ok":true,"queueId":"intake-default","status":"active"}',
  "queues.drain": '{"ok":true,"queueId":"intake-default","status":"draining"}',
};
