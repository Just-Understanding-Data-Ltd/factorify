/**
 * The control-plane catalog: every use case's contract, in the order the server registers them.
 * The HTTP routes, the `factorify cp` CLI and the MCP tools are all derived from it, and
 * `contracts.test.ts` proves the server's use cases match it entry for entry.
 */
import * as admin from "./features/admin/contract";
import * as annotations from "./features/annotations/contract";
import * as approvals from "./features/approvals/contract";
import * as bandits from "./features/bandits/contract";
import * as benchmarks from "./features/benchmarks/contract";
import * as comparisons from "./features/comparisons/contract";
import * as economics from "./features/economics/contract";
import * as enrichments from "./features/enrichments/contract";
import * as events from "./features/events/contract";
import * as factories from "./features/factories/contract";
import * as proposals from "./features/proposals/contract";
import * as providers from "./features/providers/contract";
import * as queues from "./features/queues/contract";
import * as refs from "./features/refs/contract";
import * as serviceAccounts from "./features/service-accounts/contract";
import * as runTelemetry from "./features/run-telemetry/contract";
import * as runTranscripts from "./features/run-transcripts/contract";
import * as runs from "./features/runs/contract";
import * as schedules from "./features/schedules/contract";
import * as sessions from "./features/sessions/contract";
import * as studio from "./features/studio/contract";
import * as supervisors from "./features/supervisors/contract";
import * as outboundWebhooks from "./features/outbound-webhooks/contract";
import * as webhooks from "./features/webhooks/contract";
import * as workspaceBudgets from "./features/workspace-budgets/contract";
import * as workers from "./features/workers/contract";
import * as workflowSignals from "./features/workflow-signals/contract";
import { READ, type UseCaseContract, type UseCaseEffects, useCaseArea } from "./platform/contract";

/** Every contract by area, for a typed call: `controlPlaneContracts.queues.listQueues`. The routes and the reference keep this order. */
export const controlPlaneContracts = {
  schedules,
  runs,
  runTranscripts,
  workflowSignals,
  studio,
  factories,
  supervisors,
  economics,
  annotations,
  comparisons,
  bandits,
  proposals,
  serviceAccounts,
  enrichments,
  runTelemetry,
  refs,
  sessions,
  admin,
  events,
  workers,
  queues,
  approvals,
  providers,
  webhooks,
  outboundWebhooks,
  workspaceBudgets,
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
  effects: contract.effects ?? READ,
}));

const ACCESS: Readonly<Record<ControlPlaneCatalogEntry["auth"], string>> = {
  "worker-bearer": "Needs the worker Bearer token.",
  "tailscale-operator": "For operators: needs the operator token when the control plane has one.",
  "signed-webhook": "Checks the trigger's HMAC signature over the exact body sent.",
};

/** What to know before calling an operation, after its summary: its details, whether it may spend, and who may call it. */
export const useCaseNotes = ({ details, effects, auth, alsoFor }: Pick<ControlPlaneCatalogEntry, "details" | "effects" | "auth" | "alsoFor">): string =>
  [
    ...(details === undefined ? [] : [details]),
    ...(effects.spends ? ["Can start work that costs money."] : []),
    alsoFor === "anyone" ? "Over HTTP anyone may call it, without a token." : ACCESS[auth],
    ...(alsoFor === "workers" ? ["Workers may call it too, with their own token."] : []),
  ].join(" ");

/** The entry for an id, or undefined when the catalog holds no such use case. */
export const findCatalogEntry = (id: string): ControlPlaneCatalogEntry | undefined =>
  controlPlaneCatalog.find((entry) => entry.id === id);
