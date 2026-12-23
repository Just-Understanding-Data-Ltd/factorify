import type { ProviderInfo } from "@factorify/provider-core";

export const openAiCompatInfo = {
  id: "openai-compat",
  displayName: "OpenAI-Compatible",
  protocol: "openai-compat",
  defaultModel: "gpt-4o-mini",
  takesBaseUrl: true,
  signInElsewhere: "An OpenAI-compatible service has no sign-in: give its base URL, and its API key if it asks for one.",
} as const satisfies ProviderInfo;
