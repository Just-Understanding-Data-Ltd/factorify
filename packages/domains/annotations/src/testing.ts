import { rowBuilder } from "@factorify/testing";
import { annotations, reviewSettings } from "./schema";

export const createAnnotationsFactory = rowBuilder(annotations);
export const createReviewSettingsFactory = rowBuilder(reviewSettings);
