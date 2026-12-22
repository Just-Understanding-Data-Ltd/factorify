import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const t3Info = {
  id: "t3",
  displayName: "T3 Code",
  protocol: "t3-mcp",
  /** What T3 Code starts a new thread with. A turn names another as "<T3's provider instance>/<model>". */
  defaultModel: "auto",
} as const satisfies ProviderInfo;
