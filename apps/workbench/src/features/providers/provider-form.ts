/** The settings of a provider while a person changes them. */
import { settingsForProtocol } from "@factorify/provider-registry/catalog";
import { Schema, Struct } from "effect";
import type { ProviderCredentialView } from "@wb/lib/types";

export const AuthModeSchema = Schema.Literals(["oauth", "api_key"]);

/** Only what was changed and is not saved yet. Everything else is as the control plane has it, also when that changes. */
export const ProviderDraftSchema = Schema.Struct({
  authMode: Schema.optionalKey(AuthModeSchema),
  apiKey: Schema.optionalKey(Schema.String),
  baseUrl: Schema.optionalKey(Schema.String),
  defaultModel: Schema.optionalKey(Schema.String),
  homePath: Schema.optionalKey(Schema.String),
  /** In percent, as it is typed. Empty for the one that holds for every provider. */
  reserve: Schema.optionalKey(Schema.String),
  /** Whether it is not asked at all once only that is left. */
  stopsAtReserve: Schema.optionalKey(Schema.Boolean),
});
export type ProviderDraft = typeof ProviderDraftSchema.Type;

const savedReserve = ({ reserve }: ProviderCredentialView): string | null => (reserve?.isOwn ? String(reserve.floorPct) : null);

const stopsNow = ({ reserve }: ProviderCredentialView): boolean => reserve?.stops === true;

/** The most that can be kept back: some of a limit has to be left to use. */
const MOST_KEPT = 95;

/** What the form shows. Edits and Save must use the same rule, so this is the one place it lives. */
export const formOf = (draft: ProviderDraft, provider: ProviderCredentialView): Required<ProviderDraft> => {
  const { takesApiKey, takesSignIn } = settingsForProtocol(provider.protocol);
  return {
    authMode: !takesSignIn ? "api_key" : !takesApiKey ? "oauth" : (draft.authMode ?? provider.authMode),
    apiKey: draft.apiKey ?? "",
    baseUrl: draft.baseUrl ?? provider.baseUrl ?? "",
    defaultModel: draft.defaultModel ?? provider.defaultModel ?? "",
    homePath: draft.homePath ?? provider.homePath ?? "",
    reserve: draft.reserve ?? savedReserve(provider) ?? "",
    stopsAtReserve: draft.stopsAtReserve ?? stopsNow(provider),
  };
};

/** What Save sends: a field that is left out keeps its value. */
export const changesOf = (draft: ProviderDraft, provider: ProviderCredentialView) => {
  const form = formOf(draft, provider);
  const apiKey = form.authMode === "api_key" ? form.apiKey.trim() : "";
  const turns = form.authMode !== provider.authMode && (draft.authMode !== undefined || apiKey !== "");
  const isNew = (typed: string, saved: string | null) => typed.trim() !== (saved ?? "");
  return {
    ...(turns ? { authMode: form.authMode } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(isNew(form.baseUrl, provider.baseUrl) ? { baseUrl: form.baseUrl.trim() } : {}),
    ...(isNew(form.defaultModel, provider.defaultModel) ? { defaultModel: form.defaultModel.trim() } : {}),
    ...(isNew(form.homePath, provider.homePath) ? { homePath: form.homePath.trim() } : {}),
    ...(isNew(form.reserve, savedReserve(provider)) ? { reserveFloorPct: form.reserve.trim() === "" ? null : Number(form.reserve) } : {}),
    ...(form.stopsAtReserve === stopsNow(provider) ? {} : { stopAtReserve: form.stopsAtReserve }),
  };
};

/** What is typed and was not when `sent` was saved. */
export const typedSince = (sent: ProviderDraft, draft: ProviderDraft): ProviderDraft => Struct.omit(draft, Struct.keys(draft).filter((field) => draft[field] === sent[field]));

/** What is missing before the changes can be saved. */
export const whyNotYet = (draft: ProviderDraft, provider: ProviderCredentialView): string | undefined => {
  const { authMode, apiKey, baseUrl, reserveFloorPct = null } = changesOf(draft, provider);
  if (reserveFloorPct !== null && !(reserveFloorPct >= 0 && reserveFloorPct <= MOST_KEPT)) return `Give the reserve as a number from 0 to ${MOST_KEPT}.`;
  if (baseUrl && !/^https?:\/\//.test(baseUrl)) return "Start the base URL with https:// or http://.";
  if (authMode === "api_key" && !apiKey && !provider.hasApiKey) return "Give the API key first.";
  if (baseUrl && !apiKey && provider.hasApiKey) return "Give the API key again: a saved key is never sent to a new address.";
  return undefined;
};
