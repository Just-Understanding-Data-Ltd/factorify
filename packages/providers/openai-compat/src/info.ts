import type { ProviderInfo } from "@factorify/provider-core";

export const openAiCompatInfo = {
  id: "openai-compat",
  displayName: "OpenAI-Compatible",
  protocol: "openai-compat",
  defaultModel: "gpt-4o-mini",
  takesBaseUrl: true,
  signInElsewhere: "An OpenAI-compatible service has no sign-in. Choose BYOK API Key, and give its base URL and key.",
} as const satisfies ProviderInfo;
