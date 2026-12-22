import { Schema } from "effect";
import { contract } from "./contract";

export const checkHealth = contract({
  id: "admin.health",
  summary: "Report liveness with the version, whether the workbench is built, online workers, queue count and live event subscribers.",
  auth: "tailscale-operator",
  alsoFor: "anyone",
  http: { method: "GET", path: "/health" },
  input: Schema.Struct({}),
});

export const backupDatabase = contract({
  id: "admin.backupDb",
  summary: "Snapshot the SQLite database now, check its integrity and keep it in R2 or locally.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/admin/backup-db" },
  input: Schema.Struct({}),
});

export const adminContracts = [checkHealth, backupDatabase] as const;
