import type { ProviderInfo } from "@factorify/provider-core";

export const antigravityInfo = {
  id: "agy",
  displayName: "Antigravity (agy)",
  protocol: "agy-stream-json",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
