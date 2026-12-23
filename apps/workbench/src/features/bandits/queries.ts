import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { BanditsTag, EventsTag, FactoriesTag } from "@wb/lib/tags";

export class BanditsQuery extends Query.Service<BanditsQuery>()("workbench/Bandits", {
  args: cp.bandits.listBandits.input.fields,
  success: cp.bandits.listBandits.output,
  error: WorkbenchApiError,
  staleTime: "15 seconds",
  tags: [BanditsTag],
}) {
  static readonly layer = this.toLayer((filter) => api.ask(cp.bandits.listBandits, filter));
}

export class SampleBanditCommand extends Command.Service<SampleBanditCommand>()("workbench/SampleBandit", {
  args: cp.bandits.selectBanditArm.input.fields,
  success: cp.bandits.selectBanditArm.output,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer((choice) => api.ask(cp.bandits.selectBanditArm, choice));
}

export class DecayBanditsCommand extends Command.Service<DecayBanditsCommand>()("workbench/DecayBandits", {
  args: cp.bandits.decayBandits.input.fields,
  success: cp.bandits.decayBandits.output,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag],
}) {
  static readonly layer = this.toLayer((decay) => api.ask(cp.bandits.decayBandits, decay));
}

export class CreateBanditArmCommand extends Command.Service<CreateBanditArmCommand>()("workbench/CreateBanditArm", {
  args: cp.bandits.createBanditArm.input.fields,
  success: cp.bandits.createBanditArm.output,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, FactoriesTag, EventsTag],
}) {
  static readonly layer = this.toLayer((arm) => api.ask(cp.bandits.createBanditArm, arm));
}

export class TriggerGepaCommand extends Command.Service<TriggerGepaCommand>()("workbench/TriggerGepa", {
  args: cp.bandits.triggerGepa.input.fields,
  success: cp.bandits.triggerGepa.output,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer((proposal) => api.ask(cp.bandits.triggerGepa, proposal));
}

export class SetBanditArmStatusCommand extends Command.Service<SetBanditArmStatusCommand>()("workbench/SetBanditArmStatus", {
  args: cp.bandits.setBanditArmStatus.input.fields,
  success: cp.bandits.setBanditArmStatus.output,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer((arm) => api.ask(cp.bandits.setBanditArmStatus, arm));
}

export const BanditsQueriesLayer = Layer.mergeAll(
  BanditsQuery.layer,
  SampleBanditCommand.layer,
  DecayBanditsCommand.layer,
  CreateBanditArmCommand.layer,
  TriggerGepaCommand.layer,
  SetBanditArmStatusCommand.layer,
);
