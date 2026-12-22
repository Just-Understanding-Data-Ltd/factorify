/**
 * Every built-in agent provider. This is the one list to add a new one to, with its name in
 * ./catalog.ts: the types hold the two together.
 */
import { antigravityProvider } from "@factorify/provider-antigravity";
import { claudeProvider } from "@factorify/provider-claude";
import { codexProvider } from "@factorify/provider-codex";
import type { AgentProvider } from "@factorify/provider-core";
import { cursorProvider } from "@factorify/provider-cursor";
import { kiroProvider } from "@factorify/provider-kiro";
import { openAiCompatProvider } from "@factorify/provider-openai-compat";
import { openCodeProvider } from "@factorify/provider-opencode";
import { piProvider } from "@factorify/provider-pi";
import { t3Provider } from "@factorify/provider-t3";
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
