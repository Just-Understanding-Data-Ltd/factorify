import type { ProviderInfo } from "@factorify/provider-core";

export const claudeInfo = {
  id: "claude",
  displayName: "Claude Code",
  protocol: "claude-agent-rpc",
  defaultModel: "sonnet",
} as const satisfies ProviderInfo;
