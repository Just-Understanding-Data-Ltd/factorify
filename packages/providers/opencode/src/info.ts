import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const openCodeInfo = {
  id: "opencode",
  displayName: "OpenCode",
  protocol: "opencode-acp",
  defaultModel: "auto",
  signInElsewhere: "OpenCode asks which model vendor to sign in to, so run `opencode auth login` on the worker's machine.",
} as const satisfies ProviderInfo;
