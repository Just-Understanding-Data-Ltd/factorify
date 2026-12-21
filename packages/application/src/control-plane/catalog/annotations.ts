import { Schema } from "effect";
import { AnnotationCreateInputSchema, AnnotationViewConfigSchema } from "../schemas";
import { contract } from "./contract";

const FactoryIdInput = Schema.Struct({ factoryId: Schema.String });

export const listAnnotations = contract({
  id: "annotations.list",
  summary: "List annotations, optionally for one factory, with the AI judge's agreement with reviewers.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/annotations" },
  input: Schema.Struct({ factoryId: Schema.optional(Schema.String) }),
});

export const createAnnotation = contract({
  id: "annotations.create",
  summary: "Record a reviewer's verdict on a run, with optional note, tags and criterion overrides.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/annotations", successStatus: 201 },
  input: AnnotationCreateInputSchema,
});

export const getAnnotationView = contract({
  id: "annotations.getView",
  summary: "Read the layout of a factory's annotation screen.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories/:factoryId/annotation-view" },
  input: FactoryIdInput,
});

export const saveAnnotationView = contract({
  id: "annotations.saveView",
  summary: "Save the layout of a factory's annotation screen.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/factories/:factoryId/annotation-view" },
  input: AnnotationViewConfigSchema,
});

export const resetAnnotationView = contract({
  id: "annotations.resetView",
  summary: "Put a factory's annotation screen back to its default layout.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/annotation-view/reset" },
  input: FactoryIdInput,
  effects: { idempotent: true },
});

export const annotationContracts = [listAnnotations, createAnnotation, getAnnotationView, saveAnnotationView, resetAnnotationView] as const;