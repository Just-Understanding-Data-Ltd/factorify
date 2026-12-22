import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const piInfo = {
  id: "pi",
  displayName: "Pi Agent",
  protocol: "pi-rpc",
  defaultModel: "auto",
} as const satisfies ProviderInfo;
