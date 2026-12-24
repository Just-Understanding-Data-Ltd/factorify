import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { outlastsDoubleClick } from "@wb/lib/double-click";
import { WorkbenchApiError } from "@wb/lib/errors";
import { asking } from "@wb/lib/queries";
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

export class LookNowCommand extends Command.Service<LookNowCommand>()("workbench/LookNow", asking(cp.supervisors.lookNow, [SupervisorTag])) {
  static readonly layer = this.toLayer((look) => api.ask(cp.supervisors.lookNow, look));
}

export class EndSupervisorCommand extends Command.Service<EndSupervisorCommand>()("workbench/EndSupervisor", asking(cp.supervisors.endLaunch, [SupervisorTag])) {
  static readonly layer = this.toLayer((end) => api.ask(cp.supervisors.endLaunch, end));
}

export class TurnSupervisorCommand extends Command.Service<TurnSupervisorCommand>()("workbench/TurnSupervisor", asking(cp.supervisors.turnSupervisor, [SupervisorTag])) {
  static readonly layer = this.toLayer((turn) => api.ask(cp.supervisors.turnSupervisor, turn));
}

export class StopFactoryCommand extends Command.Service<StopFactoryCommand>()("workbench/StopFactory", asking(cp.factories.stopFactory, [FactoriesTag, SupervisorTag])) {
  static readonly layer = this.toLayer((stop) => outlastsDoubleClick(api.ask(cp.factories.stopFactory, stop)));
}

export class StartFactoryCommand extends Command.Service<StartFactoryCommand>()("workbench/StartFactory", asking(cp.factories.startFactory, [FactoriesTag, SupervisorTag])) {
  static readonly layer = this.toLayer((start) => outlastsDoubleClick(api.ask(cp.factories.startFactory, start)));
}

export const FactoriesQueriesLayer = Layer.mergeAll(
  SupervisorQuery.layer,
  LookNowCommand.layer,
  EndSupervisorCommand.layer,
  TurnSupervisorCommand.layer,
  StopFactoryCommand.layer,
  StartFactoryCommand.layer,
);
