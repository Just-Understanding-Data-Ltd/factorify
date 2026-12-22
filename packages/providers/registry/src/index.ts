/**
 * Every built-in agent provider. This is the one list to add a new one to, with its name in
 * ./catalog.ts: the types hold the two together.
 */
import { antigravityProvider } from "@tx-agent-kit/provider-antigravity";
import { claudeProvider } from "@tx-agent-kit/provider-claude";
import { codexProvider } from "@tx-agent-kit/provider-codex";
import type { AgentProvider } from "@tx-agent-kit/provider-core";
import { cursorProvider } from "@tx-agent-kit/provider-cursor";
import { kiroProvider } from "@tx-agent-kit/provider-kiro";
import { openAiCompatProvider } from "@tx-agent-kit/provider-openai-compat";
import { openCodeProvider } from "@tx-agent-kit/provider-opencode";
import { piProvider } from "@tx-agent-kit/provider-pi";
import { t3Provider } from "@tx-agent-kit/provider-t3";
import { type BuiltInProviderInfo, currentProtocol, PROVIDER_CATALOG, type ProviderId } from "./catalog";

const BY_ID: Readonly<Record<ProviderId, AgentProvider>> = {
  claude: claudeProvider,
  codex: codexProvider,
  agy: antigravityProvider,
  pi: piProvider,
  cursor: cursorProvider,
  kiro: kiroProvider,
  opencode: openCodeProvider,
  t3: t3Provider,
  "openai-compat": openAiCompatProvider,
};

export interface BuiltInProvider extends AgentProvider {
  readonly info: BuiltInProviderInfo;
}

export const AGENT_PROVIDERS: ReadonlyArray<BuiltInProvider> = PROVIDER_CATALOG.map((info) => ({ ...BY_ID[info.id], info }));

/** The provider a session's or a credential's stored protocol names; undefined for one this version does not have. */
export const providerForProtocol = (protocol: string): BuiltInProvider | undefined =>
  AGENT_PROVIDERS.find(({ info }) => info.protocol === currentProtocol(protocol));

/** The provider with this id, as a factory's arm or a step names it. */
export const providerById = (id: string): BuiltInProvider | undefined => AGENT_PROVIDERS.find(({ info }) => info.id === id);
