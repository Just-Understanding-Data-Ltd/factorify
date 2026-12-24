/** What can happen on the panel of one provider, and what its parts are drawn from. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { type ProviderDraft, ProviderDraftSchema, whyNotYet } from "@wb/features/providers/provider-form";
import type { Machine, Standing } from "@wb/features/providers/standing";
import type { ProviderCredentialView } from "@wb/lib/types";

const RefusedAtSchema = Schema.Literals(["sign-in", "save", "removal"]);
export type RefusedAt = typeof RefusedAtSchema.Type;

export const PanelMessage = UiSchema.TaggedEnum({
  Changed: { change: ProviderDraftSchema },
  /** `null` for one that is not in the list, which is then typed. */
  ModelPicked: { model: Schema.NullOr(Schema.String) },
  Discarded: {},
  SaveAsked: {},
  /** What was typed when it was sent. More may have been since. */
  Saved: { sent: ProviderDraftSchema },
  KeyRemovalAsked: {},
  MachinePicked: { workerId: Schema.String },
  SignInAsked: {},
  PageOpened: { flowId: Schema.String },
  CodeTyped: { code: Schema.String },
  CodeGiven: { flowId: Schema.String },
  CodeTaken: {},
  SignInCancelled: { flowId: Schema.String },
  SignedIn: {},
  Toggled: { enabled: Schema.Boolean },
  CheckAsked: {},
  AllModelsAsked: {},
  RemovalAsked: {},
  RemovalDeclined: {},
  RemovalConfirmed: {},
  Removed: {},
  /** Something of no consequence for what is on the page went well: `title` says what. */
  Done: { title: Schema.optionalKey(Schema.String), text: Schema.optionalKey(Schema.String) },
  Failed: { what: Schema.String, why: Schema.String },
  /** The same for what is said beside the button that was pressed. */
  Refused: { where: RefusedAtSchema, why: Schema.String },
});
export type PanelMessage = typeof PanelMessage.Type;

export const PanelModelSchema = Schema.Struct({
  draft: ProviderDraftSchema,
  /** Set once a person wants a model that is not in the list. */
  typesModel: Schema.Boolean,
  /** The machine that a person picked to sign in on. */
  workerId: Schema.NullOr(Schema.String),
  /** The sign-in whose page was opened from here. */
  openedFlowId: Schema.NullOr(Schema.String),
  code: Schema.String,
  isBusy: Schema.Boolean,
  refusal: Schema.NullOr(Schema.Struct({ where: RefusedAtSchema, why: Schema.String })),
  showsAllModels: Schema.Boolean,
  asksRemoval: Schema.Boolean,
});

export interface Panel {
  readonly provider: ProviderCredentialView;
  readonly standing: Standing;
  /** The machines that run agents, and those of them that have this one. */
  readonly machines: ReadonlyArray<Machine>;
  readonly withAgent: ReadonlyArray<Machine>;
  /** Null until the page knows what time it is. */
  readonly now: number | null;
  readonly model: typeof PanelModelSchema.Type;
  readonly form: Required<ProviderDraft>;
}

/** What is missing before the changes can be saved. */
export const whatIsMissing = (draft: ProviderDraft, provider: ProviderCredentialView, typesModel: boolean): string | undefined =>
  typesModel && !draft.defaultModel?.trim() ? "Give the name of the model first." : whyNotYet(draft, provider);
