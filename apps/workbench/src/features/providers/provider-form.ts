import type { ProviderCredentialView } from "../../lib/types";

/** The editable provider settings the Providers page keeps as a draft. */
export interface ProviderFormDraft {
  readonly draftProviderId: string;
  readonly authMode: "oauth" | "api_key";
  readonly baseUrlInput: string;
  readonly defaultModelInput: string;
  readonly homePathInput: string;
}

type ProviderServerValues = Pick<ProviderCredentialView, "providerId" | "authMode" | "baseUrl" | "defaultModel" | "homePath">;

/**
 * The draft is live only for the provider it was started on; otherwise the form shows the
 * server's values. Edits and Save must use the same rule, so this is the one place it lives.
 */
export const providerFormDraft = (draft: ProviderFormDraft, selected: ProviderServerValues | undefined): ProviderFormDraft =>
  selected === undefined || draft.draftProviderId === selected.providerId
    ? draft
    : {
        draftProviderId: selected.providerId,
        authMode: selected.authMode,
        baseUrlInput: selected.baseUrl ?? "",
        defaultModelInput: selected.defaultModel ?? "",
        homePathInput: selected.homePath ?? "",
      };
