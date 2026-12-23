import type { ProviderInfo } from "@factorify/provider-core";

export const codexInfo = {
  id: "codex",
  displayName: "Codex (OpenAI)",
  protocol: "codex-app-server",
  defaultModel: "auto",
  takesBaseUrl: true,
} as const satisfies ProviderInfo;
