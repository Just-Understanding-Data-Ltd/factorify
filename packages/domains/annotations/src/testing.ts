// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { annotations } from "./schema";
import { annotationViews } from "./schema.control-plane";

export const annotationsFactory = makeTableFactory(annotations, {
  required: ["tenantId"],
});

export const createAnnotationsFactory = annotationsFactory.buildInsert;

export const annotationViewsFactory = makeTableFactory(annotationViews);

export const createAnnotationViewsFactory = annotationViewsFactory.buildInsert;

export const testFactories = {
  "annotations": createAnnotationsFactory,
  "annotation_views": createAnnotationViewsFactory,
};
