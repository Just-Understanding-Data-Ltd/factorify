import { Schema } from "effect";
import {
  BanditArmStatusInputSchema,
  BanditDecayInputSchema,
  BanditSelectInputSchema,
  FunnelEvalInputSchema,
  GepaTriggerInputSchema,
} from "../schemas";
import { BanditArmCreateInputSchema } from "../schemas-execution";
import { contract, QueryText, READ, SPENDS, WRITE, WRITE_IDEMPOTENT } from "./contract";

export const listBandits = contract({
  id: "bandits.list",
  summary: "List the arms with how well each does, how sure that is, and which to retire, factory by factory.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/bandits" },
  input: Schema.Struct({ factoryId: QueryText("Only the arms of this factory, with their metrics.") }),
});

export const listFunnelTemplates = contract({
  id: "bandits.funnelTemplates",
  summary: "List the built-in conversion funnel templates.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/bandits/funnel-templates" },
  input: Schema.Struct({}),
});

export const evaluateFunnel = contract({
  id: "bandits.evaluateFunnel",
  summary: "Attribute a funnel's drop-off to its stages and phrase the bottleneck as GEPA feedback.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/funnel" },
  input: FunnelEvalInputSchema,
  effects: READ,
});

export const createBanditArm = contract({
  id: "bandits.createArm",
  summary: "Create a bandit arm from an operator-typed config, stamped with its role and config hash.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/arms", successStatus: 201 },
  input: BanditArmCreateInputSchema,
  effects: WRITE,
});

export const selectBanditArm = contract({
  id: "bandits.select",
  summary: "Select an active arm for a factory, paced by provider quota when pacing is enabled.",
  details: "An arm with less than `minShareFloor` of the posts (10% unless told otherwise) goes first; otherwise the choice is by Thompson sampling.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/select" },
  input: BanditSelectInputSchema,
  effects: WRITE,
});

export const decayBandits = contract({
  id: "bandits.decay",
  summary: "Decay the evidence of active arms (default factor 0.95), for one factory or all.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/decay" },
  input: BanditDecayInputSchema,
  effects: WRITE,
});

export const setBanditArmStatus = contract({
  id: "bandits.setArmStatus",
  summary: "Activate, park as candidate, or retire a bandit arm.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/:armId/status" },
  input: Schema.Struct({ ...BanditArmStatusInputSchema.fields, armId: Schema.String }),
  effects: WRITE_IDEMPOTENT,
});

export const triggerGepa = contract({
  id: "bandits.triggerGepa",
  summary: "Ask an agent for better instructions for one of a factory's agents, learnt from its runs that went wrong. Answers with the run that proposes them as a candidate arm.",
  details: "Off by default: it needs `enabled = true` under `[gepa]` in config.toml, and `improve` on the factory. No run uses the candidate until it is activated. It is refused when there is nothing new to learn from. `notice` says when the run waits because no online worker can ask the provider.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/bandits/gepa/trigger",
    successStatus: 201,
    otherStatuses: { 409: "One is under way already, or the day's limit is reached" },
  },
  input: GepaTriggerInputSchema,
  effects: SPENDS,
});

export const contracts = [listBandits, listFunnelTemplates, evaluateFunnel, createBanditArm, selectBanditArm, decayBandits, setBanditArmStatus, triggerGepa] as const;
