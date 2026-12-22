import { Schema } from "effect";
import { WorkflowDetailViewConfigSchema } from "@tx-agent-kit/factories/api";
import { contract } from "./contract";

export const FactoryIdInput = Schema.Struct({ factoryId: Schema.String });

export const listFactories = contract({
  id: "factories.list",
  summary: "List every factory with the payload fields its runs take, and every rubric.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories" },
  input: Schema.Struct({}),
});

export const getWorkflowView = contract({
  id: "factories.getWorkflowView",
  summary: "Read the layout of a factory's workflow detail page.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories/:factoryId/workflow-view" },
  input: FactoryIdInput,
});

export const saveWorkflowView = contract({
  id: "factories.saveWorkflowView",
  summary: "Save the layout of a factory's workflow detail page.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/factories/:factoryId/workflow-view" },
  input: Schema.Struct({ ...WorkflowDetailViewConfigSchema.fields, ...FactoryIdInput.fields }),
});

export const resetWorkflowView = contract({
  id: "factories.resetWorkflowView",
  summary: "Put a factory's workflow detail page back to its default layout.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/workflow-view/reset" },
  input: FactoryIdInput,
  effects: { idempotent: true },
});

export const factoryContracts = [listFactories, getWorkflowView, saveWorkflowView, resetWorkflowView] as const;