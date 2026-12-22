import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const kiroInfo = {
  id: "kiro",
  displayName: "Kiro",
  protocol: "kiro-acp",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
