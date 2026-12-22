/**
 * The agents Factorify can run, by name. Plain data with no program behind it, for the control plane
 * and the browser. ./index.ts has the agents themselves.
 */
import { antigravityInfo } from "@tx-agent-kit/provider-antigravity/info";
import { claudeInfo } from "@tx-agent-kit/provider-claude/info";
import { codexInfo } from "@tx-agent-kit/provider-codex/info";
import type { ProviderInfo } from "@tx-agent-kit/provider-core";
import { cursorInfo } from "@tx-agent-kit/provider-cursor/info";
import { kiroInfo } from "@tx-agent-kit/provider-kiro/info";
import { openAiCompatInfo } from "@tx-agent-kit/provider-openai-compat/info";
import { openCodeInfo } from "@tx-agent-kit/provider-opencode/info";
import { piInfo } from "@tx-agent-kit/provider-pi/info";
import { t3Info } from "@tx-agent-kit/provider-t3/info";

/** Every built-in provider, in the order they are shown. */
export const PROVIDER_CATALOG = [
  claudeInfo,
  codexInfo,
  antigravityInfo,
  piInfo,
  cursorInfo,
  kiroInfo,
  openCodeInfo,
  t3Info,
  openAiCompatInfo,
] as const;

export type BuiltInProviderInfo = (typeof PROVIDER_CATALOG)[number];
export type ProviderId = BuiltInProviderInfo["id"];
export type AgentProtocolKind = BuiltInProviderInfo["protocol"];

export const AGENT_PROTOCOLS: ReadonlyArray<AgentProtocolKind> = PROVIDER_CATALOG.map(({ protocol }) => protocol);

/**
 * Antigravity was stored as "acp" before Factorify spoke the Agent Client Protocol. Databases,
 * scripts and workers from then still say so, and the name is never given to anything else.
 */
export const LEGACY_ANTIGRAVITY_PROTOCOL = "acp";

/** The value a protocol is stored under today. */
export const currentProtocol = (protocol: string): string =>
  protocol === LEGACY_ANTIGRAVITY_PROTOCOL ? antigravityInfo.protocol : protocol;

/** What is known of the provider that speaks a protocol, under its present or its older name. */
export const infoForProtocol = (protocol: string): ProviderInfo | undefined =>
  PROVIDER_CATALOG.find((info) => info.protocol === currentProtocol(protocol));
