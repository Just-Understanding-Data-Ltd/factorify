/**
 * The control-plane catalog: every use case's contract, in the order the server registers them.
 * The HTTP routes, the `factorify cp` CLI and the MCP tools are all derived from it, and
 * `catalog.test.ts` proves the server's use cases match it entry for entry.
 */
import * as admin from "./admin";
import * as annotations from "./annotations";
import * as approvals from "./approvals";
import * as bandits from "./bandits";
import * as benchmarks from "./benchmarks";
import * as comparisons from "./comparisons";
import * as enrichments from "./enrichments";
import * as events from "./events";
import * as factories from "./factories";
import * as providers from "./providers";
import * as queues from "./queues";
import * as quotas from "./quotas";
import * as serviceAccounts from "./service-accounts";
import * as runTelemetry from "./run-telemetry";
import * as runTranscripts from "./run-transcripts";
import * as runs from "./runs";
import * as schedules from "./schedules";
import * as sessions from "./sessions";
import * as studio from "./studio";
import * as webhooks from "./webhooks";
import * as workers from "./workers";
import * as workflowSignals from "./workflow-signals";
import { type UseCaseContract, type UseCaseEffects, useCaseArea, useCaseEffects } from "./contract";

/** Every contract by area, for a typed call: `controlPlaneContracts.queues.listQueues`. The routes and the reference keep this order. */
export const controlPlaneContracts = {
  schedules,
  runs,
  runTranscripts,
  workflowSignals,
  studio,
  factories,
  annotations,
  comparisons,
  bandits,
  quotas,
  serviceAccounts,
  enrichments,
  runTelemetry,
  sessions,
  admin,
  events,
  workers,
  queues,
  approvals,
  providers,
  webhooks,
  benchmarks,
};

const contracts = Object.values(controlPlaneContracts).flatMap((area): ReadonlyArray<UseCaseContract> => area.contracts);

/** A contract with its area and resolved effects, as every surface sees it. */
export interface ControlPlaneCatalogEntry extends UseCaseContract {
  readonly area: string;
  readonly effects: UseCaseEffects;
}

/** Every control-plane use case, in the order the server registers them. */
export const controlPlaneCatalog: ReadonlyArray<ControlPlaneCatalogEntry> = contracts.map((contract) => ({
  ...contract,
  area: useCaseArea(contract.id),
  effects: useCaseEffects(contract),
}));

/** The entry for an id, or undefined when the catalog holds no such use case. */
export const findCatalogEntry = (id: string): ControlPlaneCatalogEntry | undefined =>
  controlPlaneCatalog.find((entry) => entry.id === id);
