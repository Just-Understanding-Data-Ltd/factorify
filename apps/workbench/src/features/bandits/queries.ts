import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { BanditsTag, EventsTag, FactoriesTag, ProvidersTag } from "@wb/lib/tags";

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

export class CreateProposalCommand extends Command.Service<CreateProposalCommand>()("workbench/CreateProposal", {
  args: cp.proposals.createProposal.input.fields,
  success: cp.proposals.createProposal.output,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer((proposal) => api.ask(cp.proposals.createProposal, proposal));
}

export class DecideProposalCommand extends Command.Service<DecideProposalCommand>()("workbench/DecideProposal", {
  args: cp.proposals.decideProposal.input.fields,
  success: cp.proposals.decideProposal.output,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer((decided) => api.ask(cp.proposals.decideProposal, decided));
}

/** Pacing goes by what workers tell of the providers, so it is read again whenever they are. */
export class PacingQuery extends Query.Service<PacingQuery>()("workbench/Pacing", {
  args: cp.bandits.getPacing.input.fields,
  success: cp.bandits.getPacing.output,
  error: WorkbenchApiError,
  staleTime: "3 seconds",
  tags: [BanditsTag, ProvidersTag],
}) {
  static readonly layer = this.toLayer((question) => api.ask(cp.bandits.getPacing, question));
}

export class SetPacingCommand extends Command.Service<SetPacingCommand>()("workbench/SetPacing", {
  args: cp.bandits.setPacing.input.fields,
  success: cp.bandits.setPacing.output,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag],
}) {
  static readonly layer = this.toLayer((pacing) => api.ask(cp.bandits.setPacing, pacing));
}

export const BanditsQueriesLayer = Layer.mergeAll(
  BanditsQuery.layer,
  SampleBanditCommand.layer,
  DecayBanditsCommand.layer,
  CreateBanditArmCommand.layer,
  CreateProposalCommand.layer,
  DecideProposalCommand.layer,
  PacingQuery.layer,
  SetPacingCommand.layer,
);
