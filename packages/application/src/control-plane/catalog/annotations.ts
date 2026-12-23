import { Schema } from "effect";
import { AnnotationVerdictSchema } from "@factorify/sdk/protocol";
import { AnnotationCreateInputSchema } from "../schemas";
import { contract, QueryCursor, QueryText, QueryWholeNumber, WRITE } from "./contract";

export const listAnnotations = contract({
  id: "annotations.list",
  summary: "Page through what people said about runs, newest first, filtered by factory, run, verdict, reviewer, review, tag or text, with how often the judge agrees with them.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/annotations" },
  input: Schema.Struct({
    factoryId: QueryText("Only those of this factory."),
    runId: QueryText("Only those of this run."),
    verdict: Schema.optional(AnnotationVerdictSchema).annotate({ description: `Only this verdict: ${AnnotationVerdictSchema.literals.join(", ")}.` }),
    reviewer: QueryText("Only those by this reviewer."),
    review: QueryText("Only those given at the review of this name."),
    tag: QueryText("Only those with this tag."),
    search: QueryText("Text in the note, a tag, the review page's own fields, or the run's title or id."),
    cursor: QueryCursor,
    limit: QueryWholeNumber(50, "How many, up to 200."),
  }),
});

export const createAnnotation = contract({
  id: "annotations.create",
  summary: "Say something about a run outside a review: a verdict once it has ended, or a note at any time, with tags and fields of your own.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/annotations",
    successStatus: 201,
    otherStatuses: { 409: "A verdict on a run that has not ended. If it waits for a review, answer that" },
  },
  input: AnnotationCreateInputSchema,
  effects: WRITE,
});

export const contracts = [listAnnotations, createAnnotation] as const;
