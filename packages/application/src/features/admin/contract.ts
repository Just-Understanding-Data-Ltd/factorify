import { Schema } from "effect";
import { SystemDiagnosisSchema } from "../../platform/schemas-diagnosis";
import { contract, WRITE } from "../../platform/contract";

export const checkHealth = contract({
  id: "admin.health",
  summary: "Report liveness with the version, whether the workbench is built, online workers, queue count and live event subscribers.",
  details: "`version` is the code that is running: the package's version and the git commit, with .changed after it when tracked files were changed. `pageBuilt` says whether the workbench's page is there to serve.",
  auth: "tailscale-operator",
  alsoFor: "anyone",
  http: { method: "GET", path: "/health" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    service: Schema.String,
    /** An older control plane says neither this nor whether its page is built. */
    version: Schema.optionalKey(Schema.String),
    pageBuilt: Schema.optionalKey(Schema.Boolean),
    onlineWorkers: Schema.Finite,
    queues: Schema.Finite,
    sseSubscribers: Schema.Finite,
    timestamp: Schema.String,
  }),
});

export const diagnoseSystem = contract({
  id: "admin.diagnose",
  summary:
    "Say in plain words whether everything is set up: versions, the workbench's page, dead settings, workers, runs nobody can take, queues, alerts and backups. A check with a todo needs doing.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/diagnosis" },
  input: Schema.Struct({}),
  output: SystemDiagnosisSchema,
});

export const backupDatabase = contract({
  id: "admin.backupDb",
  summary: "Snapshot the SQLite database now, check its integrity and keep it in R2 or locally.",
  details: "R2 keeps the newest backup of each of the last 24 hours and the last 30 days that have one. Without R2, the newest 24 stay in a local folder.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/admin/backup-db",
    otherStatuses: { 409: "A backup is under way already" },
  },
  input: Schema.Struct({}),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    integrityOk: Schema.Literal(true),
    /** Where it is in R2; null without R2. */
    r2Key: Schema.NullOr(Schema.String),
    /** Where it is on this machine; null when it is in R2. */
    localPath: Schema.NullOr(Schema.String),
    /** How many older copies went for it. */
    prunedCount: Schema.Finite,
  }),
  effects: WRITE,
});

export const contracts = [checkHealth, diagnoseSystem, backupDatabase] as const;
