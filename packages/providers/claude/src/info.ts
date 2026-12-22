import type { ProviderInfo } from "@tx-agent-kit/provider-core";

export const claudeInfo = {
  id: "claude",
  displayName: "Claude Code",
  protocol: "claude-agent-rpc",
  defaultModel: "sonnet",
} as const satisfies ProviderInfo;
