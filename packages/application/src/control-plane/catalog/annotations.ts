import { Schema } from "effect";
import { AnnotationVerdictSchema } from "@factorify/sdk/protocol";
import { AnnotationCreateInputSchema } from "../schemas";
import { contract, QueryWholeNumber, WRITE } from "./contract";

export const listAnnotations = contract({
  id: "annotations.list",
  summary: "Page through what people said about runs, newest first, filtered by factory, run, verdict, reviewer, review, tag or text, with how often the judge agrees with them.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/annotations" },
  input: Schema.Struct({
    factoryId: Schema.optional(Schema.String),
    runId: Schema.optional(Schema.String),
    verdict: Schema.optional(AnnotationVerdictSchema),
    reviewer: Schema.optional(Schema.String),
    /** The name of the review it was given at. */
    review: Schema.optional(Schema.String),
    tag: Schema.optional(Schema.String),
    /** Text in the note, a tag, the review page's own fields, or the run's title or id. */
    search: Schema.optional(Schema.String),
    cursor: Schema.optional(Schema.String),
    limit: QueryWholeNumber(50),
  }),
});

export const createAnnotation = contract({
  id: "annotations.create",
  summary: "Say something about a run outside a review: a verdict once it has ended, or a note at any time, with tags and fields of your own.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/annotations", successStatus: 201 },
  input: AnnotationCreateInputSchema,
  effects: WRITE,
});

export const contracts = [listAnnotations, createAnnotation] as const;
