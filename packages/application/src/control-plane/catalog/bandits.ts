import { Schema } from "effect";
import {
  BanditArmStatusInputSchema,
  BanditDecayInputSchema,
  BanditSelectInputSchema,
  FunnelEvalInputSchema,
  GepaTriggerInputSchema,
} from "../schemas";
import { BanditArmCreateInputSchema } from "../schemas-execution";
import { contract } from "./contract";

export const listBandits = contract({
  id: "bandits.list",
  summary: "List bandit arms with credible intervals and each factory's kill-and-spawn verdict.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/bandits" },
  input: Schema.Struct({ factoryId: Schema.optional(Schema.String) }),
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
  effects: { readOnly: true, idempotent: true },
});

export const createBanditArm = contract({
  id: "bandits.createArm",
  summary: "Create a bandit arm from an operator-typed config, stamped with its role and config hash.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/arms", successStatus: 201 },
  input: BanditArmCreateInputSchema,
});

export const selectBanditArm = contract({
  id: "bandits.select",
  summary: "Select an active arm for a factory, paced by provider quota when pacing is enabled.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/select" },
  input: BanditSelectInputSchema,
  effects: { idempotent: false },
});

export const decayBandits = contract({
  id: "bandits.decay",
  summary: "Decay the evidence of active arms (default factor 0.95), for one factory or all.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/decay" },
  input: BanditDecayInputSchema,
  effects: { idempotent: false },
});

export const setBanditArmStatus = contract({
  id: "bandits.setArmStatus",
  summary: "Activate, park as candidate, or retire a bandit arm.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/:armId/status" },
  input: Schema.Struct({ ...BanditArmStatusInputSchema.fields, armId: Schema.String }),
  effects: { idempotent: true },
});

export const triggerGepa = contract({
  id: "bandits.triggerGepa",
  summary: "Ask an agent for better instructions for one of a factory's agents, learnt from its runs that went wrong. Answers with the run that proposes them as a candidate arm.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/gepa/trigger", successStatus: 201 },
  input: GepaTriggerInputSchema,
});

export const banditContracts = [listBandits, listFunnelTemplates, evaluateFunnel, createBanditArm, selectBanditArm, decayBandits, setBanditArmStatus, triggerGepa] as const;