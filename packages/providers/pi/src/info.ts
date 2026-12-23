import type { ProviderInfo } from "@factorify/provider-core";

export const piInfo = {
  id: "pi",
  displayName: "Pi Agent",
  protocol: "pi-rpc",
  defaultModel: "auto",
  signInElsewhere: "Pi signs in to a model vendor in a terminal, so run `pi auth login anthropic`, or with the name of another vendor, on the worker's machine.",
} as const satisfies ProviderInfo;
