import type { ProviderInfo } from "@factorify/provider-core";

export const cursorInfo = {
  id: "cursor",
  displayName: "Cursor",
  protocol: "cursor-acp",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
