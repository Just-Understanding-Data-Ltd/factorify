/** What can be asked of a model that makes images, video or audio. */
import { Schema } from "effect";

export const MediaKindSchema = Schema.Literals(["image", "video", "audio"]);
export type MediaKind = typeof MediaKindSchema.Type;

/**
 * What a reference is for. A model declares the roles it takes, each with the kind of file.
 *
 * - `first-frame`, `last-frame`: the video starts or ends on this image.
 * - `subject`: a person, animal or thing to keep recognisable.
 * - `style`: copy the look, not the content.
 * - `motion`: copy the movement or camera work of this video.
 * - `lip-sync`: the lips follow this speech.
 * - `voice`: a sample of the voice to speak with.
 * - `source`: the file to change; everything not asked for stays.
 * - `mask`: which part of the source to change.
 * - `extend`: carry on where this file stops. For the provider's own earlier work use `continueFrom`.
 * - `guide`: context the prompt refers to, when the model has no more exact role for it.
 */
export const ReferenceRoleSchema = Schema.Literals([
  "first-frame",
  "last-frame",
  "subject",
  "style",
  "motion",
  "lip-sync",
  "voice",
  "source",
  "mask",
  "extend",
  "guide",
]);
export type ReferenceRole = typeof ReferenceRoleSchema.Type;

/** A published file, as `publishFile` and an earlier `generate` answer with. */
export interface MediaArtifact {
  readonly uri: string;
  readonly sha256: string;
  readonly mimeType: string;
  readonly bytes: number;
}

/** A file given to a model. Several of one role keep their order, for prompts that count them. */
export type MediaReference = {
  readonly kind: MediaKind;
  readonly role: ReferenceRole;
  /** How strongly it counts, from 0 to 1, where the model has such a setting. */
  readonly strength?: number;
} & ({ readonly uri: string } | { readonly artifact: MediaArtifact });

/** A reference as a provider gets it. The hash and the type are there when the file was published by a run. */
export interface ReferenceFile {
  readonly kind: MediaKind;
  readonly role: ReferenceRole;
  readonly strength?: number;
  readonly uri: string;
  readonly sha256?: string;
  readonly mimeType?: string;
}

/** What was made: a published file, and what it takes to carry on from it. */
export const GeneratedMediaSchema = Schema.Struct({
  uri: Schema.String,
  sha256: Schema.String,
  mimeType: Schema.String,
  bytes: Schema.Number,
  /** `<provider>/<model id>`. */
  model: Schema.String,
  /** The provider's own id of the request, for `continueFrom`. A few providers give none. */
  requestId: Schema.optionalKey(Schema.String),
  /** What the provider said it cost, or the estimate when it does not say. */
  costMillicents: Schema.Number,
});
export type GeneratedMedia = typeof GeneratedMediaSchema.Type;

/** A file a model made, not yet published. */
export interface MadeMedia {
  /** Within the run's folder. */
  readonly path: string;
  /** `<provider>/<model id>`. */
  readonly model: string;
  /** The provider's id of the request, for carrying on from it. */
  readonly requestId?: string;
  readonly costMillicents: number;
}

/** One request, as plain JSON. */
export interface MediaRequest {
  readonly kind: MediaKind;
  /** `<provider>/<model id>`. */
  readonly model: string;
  readonly prompt?: string;
  readonly references: ReadonlyArray<ReferenceFile>;
  /** The provider's ids of earlier requests to carry on from, oldest first. */
  readonly continueFrom: ReadonlyArray<string>;
  readonly durationSec?: number;
  readonly aspectRatio?: string;
  readonly seed?: number;
  /** The model's own settings, encoded by its schema. */
  readonly options?: Schema.Json;
}

/** The provider in a model's full name. A model id may itself hold slashes. */
export const providerOf = (model: string): string => model.slice(0, Math.max(0, model.indexOf("/")));

/** What a worker registers when it has a provider's key, and a run asks for to reach one. */
export const mediaCapability = (providerId: string): string => `media:${providerId}`;
