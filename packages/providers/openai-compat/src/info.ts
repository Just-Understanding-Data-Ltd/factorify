import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const openAiCompatInfo = {
  id: "openai-compat",
  displayName: "OpenAI-Compatible",
  protocol: "openai-compat",
  defaultModel: "gpt-4o-mini",
} as const satisfies ProviderInfo;
