import type { ProviderInfo } from "@factorify/provider-core";

export const piInfo = {
  id: "pi",
  displayName: "Pi Agent",
  protocol: "pi-rpc",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
