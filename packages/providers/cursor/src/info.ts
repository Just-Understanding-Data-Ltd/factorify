import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const cursorInfo = {
  id: "cursor",
  displayName: "Cursor",
  protocol: "cursor-acp",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
