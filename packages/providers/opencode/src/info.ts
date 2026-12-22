import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const openCodeInfo = {
  id: "opencode",
  displayName: "OpenCode",
  protocol: "opencode-acp",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
