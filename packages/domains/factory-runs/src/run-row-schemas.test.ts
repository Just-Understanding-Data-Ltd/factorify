import { getTableColumns, type Table } from "drizzle-orm";
import { expect, it } from "vitest";
import * as rows from "./run-row-schemas";
import * as tables from "./schema";

const WITHHELD = ["approval_gates.deferred_token", "workflow_signals.deferred_token"];

const served = (name: string, table: Table) =>
  Object.keys(getTableColumns(table)).filter((column) => !WITHHELD.includes(`${name}.${column}`)).sort();

it("names every column of a table that is served, but for the token that answers a wait", () => {
  const schemas = {
    factory_runs: [rows.FactoryRunRowSchema, tables.factoryRuns],
    factory_events: [rows.FactoryEventRowSchema, tables.factoryEvents],
    run_enrichments: [rows.RunEnrichmentSchema, tables.runEnrichments],
    workflow_journal: [rows.JournalEntrySchema, tables.workflowJournal],
    approval_gates: [rows.ApprovalGateSchema, tables.approvalGates],
    workflow_signals: [rows.WorkflowSignalSchema, tables.workflowSignals],
    run_activities: [rows.RunActivitySchema, tables.runActivities],
    run_metrics: [rows.RunMetricSchema, tables.runMetrics],
    run_external_refs: [rows.ExternalRefSchema, tables.runExternalRefs],
    artifacts: [rows.RunArtifactSchema, tables.artifacts],
    run_spans: [rows.RunSpanSchema, tables.runSpans],
  } as const;
  for (const [name, [schema, table]] of Object.entries(schemas)) {
    expect(Object.keys(schema.fields).sort(), name).toEqual(served(name, table));
  }
});
