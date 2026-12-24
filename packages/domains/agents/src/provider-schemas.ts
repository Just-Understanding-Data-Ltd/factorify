import { Schema } from "effect";
import { OptionDescriptorSchema, ProviderLimitSchema, ProviderModelSchema } from "@factorify/provider-core/model";
import { AgentProtocolSchema } from "./transcript-inputs";

const optionalText = Schema.optionalKey(Schema.String);
const nullableText = Schema.NullOr(Schema.String);
/** A field that keeps its value when it is absent, and is cleared by null. */
const changeOfText = Schema.optionalKey(nullableText);

const ProviderAuthModeSchema = Schema.Literals(["oauth", "api_key"]);
const ProviderOAuthStatusSchema = Schema.Literals(["unknown", "authenticated", "unauthenticated", "pending"]);
const OAuthFlowStatusSchema = Schema.Literals(["pending", "awaiting_url", "awaiting_code", "authenticated", "failed", "cancelled"]);
export type OAuthFlowStatus = typeof OAuthFlowStatusSchema.Type;

/** A sign-in that a worker carries out while an operator follows it. */
export const PublicOAuthFlowViewSchema = Schema.Struct({
  flowId: Schema.String,
  providerId: Schema.String,
  status: OAuthFlowStatusSchema,
  authMethod: Schema.String,
  signInUrl: nullableText,
  userCode: nullableText,
  /** From when a person gave the code until the sign-in ends. */
  hasSubmittedCode: Schema.Boolean,
  workerId: nullableText,
  /** What to do next, or once it has ended how it did. */
  detailMessage: nullableText,
  createdAt: Schema.String,
  updatedAt: Schema.String,
}).annotate({ identifier: "ProviderSignIn" });
export type PublicOAuthFlowView = typeof PublicOAuthFlowViewSchema.Type;

/** The models an instance offers, each with its own settings. */
export const ReportedModelsSchema = Schema.Struct({
  models: Schema.Array(ProviderModelSchema),
  /** What a model that is not listed, or does not name its settings, takes. */
  fallbackOptions: Schema.Array(OptionDescriptorSchema),
});

/** What is left of an instance's limits. None when nothing limits it, as when a key pays. */
const ReportedLimits = { limits: Schema.Array(ProviderLimitSchema) };

/** A provider as an operator sees it: of its key, only that there is one and how it ends. */
export const PublicProviderViewSchema = Schema.Struct({
  providerId: Schema.String,
  displayName: Schema.String,
  protocol: Schema.String,
  enabled: Schema.Boolean,
  authMode: ProviderAuthModeSchema,
  hasApiKey: Schema.Boolean,
  keyHint: nullableText,
  binaryPath: nullableText,
  homePath: nullableText,
  baseUrl: nullableText,
  defaultModel: nullableText,
  isBuiltin: Schema.Boolean,
  oauthStatus: ProviderOAuthStatusSchema,
  oauthAccount: nullableText,
  updatedAt: Schema.String,
  activeOAuthFlow: Schema.NullOr(PublicOAuthFlowViewSchema),
  /** The last sign-in, when it failed within the last hour. Absent from an older control plane. */
  failedOAuthFlow: Schema.optionalKey(Schema.NullOr(PublicOAuthFlowViewSchema)),
  /** As last reported by a worker that has the agent; null until one has. Absent from an older control plane. */
  offered: Schema.optionalKey(Schema.NullOr(Schema.Struct({ ...ReportedModelsSchema.fields, reportedAt: Schema.String, workerId: nullableText }))),
  /**
   * What is left now of its subscription's limits, by the last report of a worker whose agent can tell; null until
   * there is one. A limit that has started again since is full. Absent from an older control plane.
   */
  remaining: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        ...ReportedLimits,
        reportedAt: Schema.String,
        /** Whether the report is recent enough to say anything about now. */
        isCurrent: Schema.Boolean,
      }),
    ),
  ),
}).annotate({ identifier: "Provider" });
export type PublicProviderView = typeof PublicProviderViewSchema.Type;

export const CreateProviderInputSchema = Schema.Struct({
  providerId: Schema.String,
  displayName: Schema.String,
  protocol: AgentProtocolSchema,
  authMode: Schema.optionalKey(ProviderAuthModeSchema),
  apiKey: optionalText,
  binaryPath: optionalText,
  homePath: optionalText,
  baseUrl: optionalText,
  defaultModel: optionalText,
});
export type CreateProviderInput = typeof CreateProviderInputSchema.Type;

export const UpdateProviderInputSchema = Schema.Struct({
  displayName: optionalText,
  enabled: Schema.optionalKey(Schema.Boolean),
  authMode: Schema.optionalKey(ProviderAuthModeSchema),
  apiKey: optionalText,
  binaryPath: changeOfText,
  homePath: changeOfText,
  baseUrl: changeOfText,
  defaultModel: changeOfText,
});
export type UpdateProviderInput = typeof UpdateProviderInputSchema.Type;

/** What a worker runs an instance with, its key in plain text. */
export const WorkerCredentialsSchema = Schema.Struct({
  providerId: Schema.String,
  /** Which agent it is an instance of; absent for a provider nobody added. */
  protocol: optionalText,
  authMode: ProviderAuthModeSchema,
  apiKey: optionalText,
  baseUrl: optionalText,
  defaultModel: optionalText,
  homePath: optionalText,
  binaryPath: optionalText,
});
export type WorkerCredentials = typeof WorkerCredentialsSchema.Type;

export const WorkerOAuthPollSchema = Schema.Struct({
  pendingFlows: Schema.Array(
    Schema.Struct({
      flowId: Schema.String,
      providerId: Schema.String,
      protocol: Schema.String,
      authMethod: Schema.String,
      binaryPath: nullableText,
      homePath: nullableText,
    }),
  ),
  submittedCodes: Schema.Array(Schema.Struct({ flowId: Schema.String, code: Schema.String })),
  cancelledFlowIds: Schema.Array(Schema.String),
  /** Every sign-in that this worker is to have under way, those it is given now among them. Absent from an older control plane. */
  openFlowIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Every enabled provider, for the worker to say which models it finds for it. `revision` changes with its settings. Absent from an older control plane. */
  instances: Schema.optionalKey(Schema.Array(Schema.Struct({ providerId: Schema.String, protocol: Schema.String, revision: Schema.String }))),
});
export type WorkerOAuthPoll = typeof WorkerOAuthPollSchema.Type;

/** The workbench links to it, so it may not be an address that runs something, such as `javascript:`. */
const WebAddress = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((text) =>
      URL.canParse(text) && ["https:", "http:"].includes(new URL(text).protocol) ? undefined : "Give an address that starts with https:// or http://",
    ),
  ),
);

export const WorkerOAuthReportSchema = Schema.Struct({
  flowId: optionalText,
  status: Schema.optionalKey(OAuthFlowStatusSchema),
  signInUrl: Schema.optionalKey(Schema.NullOr(WebAddress)),
  userCode: changeOfText,
  detailMessage: changeOfText,
  providerStatuses: Schema.optionalKey(
    Schema.Array(Schema.Struct({ providerId: Schema.String, oauthStatus: ProviderOAuthStatusSchema, oauthAccount: changeOfText })),
  ),
  workerId: optionalText,
  providerModels: Schema.optionalKey(Schema.Array(Schema.Struct({ providerId: Schema.String, ...ReportedModelsSchema.fields }))),
  /** Only of providers whose agent said. An older control plane passes over it. */
  providerLimits: Schema.optionalKey(Schema.Array(Schema.Struct({ providerId: Schema.String, ...ReportedLimits }))),
});
export type WorkerOAuthReport = typeof WorkerOAuthReportSchema.Type;
