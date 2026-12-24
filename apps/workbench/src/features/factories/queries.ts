import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { FactoriesTag, SupervisorTag } from "@wb/lib/tags";

/** How the supervisor of a factory stands, and what it found and did before. */
export class SupervisorQuery extends Query.Service<SupervisorQuery>()("workbench/Supervisor", {
  args: cp.supervisors.getSupervisor.input.fields,
  success: cp.supervisors.getSupervisor.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [SupervisorTag],
}) {
  static readonly layer = this.toLayer((of) => api.ask(cp.supervisors.getSupervisor, of));
}

export class LookNowCommand extends Command.Service<LookNowCommand>()("workbench/LookNow", {
  args: cp.supervisors.lookNow.input.fields,
  success: cp.supervisors.lookNow.output,
  error: WorkbenchApiError,
  invalidates: () => [SupervisorTag],
}) {
  static readonly layer = this.toLayer((look) => api.ask(cp.supervisors.lookNow, look));
}

export class EndSupervisorCommand extends Command.Service<EndSupervisorCommand>()("workbench/EndSupervisor", {
  args: cp.supervisors.endLaunch.input.fields,
  success: cp.supervisors.endLaunch.output,
  error: WorkbenchApiError,
  invalidates: () => [SupervisorTag],
}) {
  static readonly layer = this.toLayer((end) => api.ask(cp.supervisors.endLaunch, end));
}

export class TurnSupervisorCommand extends Command.Service<TurnSupervisorCommand>()("workbench/TurnSupervisor", {
  args: cp.supervisors.turnSupervisor.input.fields,
  success: cp.supervisors.turnSupervisor.output,
  error: WorkbenchApiError,
  invalidates: () => [SupervisorTag],
}) {
  static readonly layer = this.toLayer((turn) => api.ask(cp.supervisors.turnSupervisor, turn));
}

export class StopFactoryCommand extends Command.Service<StopFactoryCommand>()("workbench/StopFactory", {
  args: cp.factories.stopFactory.input.fields,
  success: cp.factories.stopFactory.output,
  error: WorkbenchApiError,
  invalidates: () => [FactoriesTag, SupervisorTag],
}) {
  static readonly layer = this.toLayer((stop) => api.ask(cp.factories.stopFactory, stop));
}

export class StartFactoryCommand extends Command.Service<StartFactoryCommand>()("workbench/StartFactory", {
  args: cp.factories.startFactory.input.fields,
  success: cp.factories.startFactory.output,
  error: WorkbenchApiError,
  invalidates: () => [FactoriesTag, SupervisorTag],
}) {
  static readonly layer = this.toLayer((start) => api.ask(cp.factories.startFactory, start));
}

export const FactoriesQueriesLayer = Layer.mergeAll(
  SupervisorQuery.layer,
  LookNowCommand.layer,
  EndSupervisorCommand.layer,
  TurnSupervisorCommand.layer,
  StopFactoryCommand.layer,
  StartFactoryCommand.layer,
);
