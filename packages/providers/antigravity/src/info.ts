import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const antigravityInfo = {
  id: "agy",
  displayName: "Antigravity (agy)",
  protocol: "agy-stream-json",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
