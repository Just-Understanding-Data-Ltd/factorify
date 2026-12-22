import type { ProviderInfo } from "@factorify/provider-core";

export const kiroInfo = {
  id: "kiro",
  displayName: "Kiro",
  protocol: "kiro-acp",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
