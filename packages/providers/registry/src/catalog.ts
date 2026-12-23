/**
 * The agents Factorify can run, by name. Plain data with no program behind it, for the control plane
 * and the browser. ./index.ts has the agents themselves.
 */
import { antigravityInfo } from "@factorify/provider-antigravity/info";
import { claudeInfo } from "@factorify/provider-claude/info";
import { codexInfo } from "@factorify/provider-codex/info";
import type { ProviderInfo } from "@factorify/provider-core";
import { cursorInfo } from "@factorify/provider-cursor/info";
import { kiroInfo } from "@factorify/provider-kiro/info";
import { openAiCompatInfo } from "@factorify/provider-openai-compat/info";
import { openCodeInfo } from "@factorify/provider-opencode/info";
import { piInfo } from "@factorify/provider-pi/info";
import { t3Info } from "@factorify/provider-t3/info";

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

const builtInFor = (protocol: string): BuiltInProviderInfo | undefined => PROVIDER_CATALOG.find((info) => info.protocol === currentProtocol(protocol));

/** What is known of the provider that speaks a protocol, under its present or its older name. */
export const infoForProtocol = (protocol: string): ProviderInfo | undefined => builtInFor(protocol);

/** What a person can set for an agent, and use it for. The provider decides that, so index.test.ts checks these against it. */
export interface ProviderSettings {
  /** False for one that only uses the accounts it is signed in to itself. */
  readonly takesApiKey: boolean;
  /** False for a service that has no accounts to sign in to, only keys. */
  readonly takesSignIn: boolean;
  /** Whether its agents can use the tools that a workflow lends them. */
  readonly takesTools: boolean;
  /** Where it keeps its account and settings, unless it is told of another folder. Absent when it takes no other. */
  readonly settingsFolder?: string;
}

const EITHER: ProviderSettings = { takesApiKey: true, takesSignIn: true, takesTools: true };

const SETTINGS: Readonly<Record<ProviderId, ProviderSettings>> = {
  claude: { ...EITHER, settingsFolder: "~/.claude" },
  codex: { ...EITHER, settingsFolder: "~/.codex" },
  agy: { ...EITHER, takesTools: false },
  pi: { ...EITHER, settingsFolder: "~/.pi/agent" },
  cursor: { ...EITHER, takesTools: false, settingsFolder: "~/.cursor" },
  kiro: { ...EITHER, takesTools: false, settingsFolder: "~/.kiro" },
  opencode: { ...EITHER, takesApiKey: false },
  t3: { takesApiKey: false, takesSignIn: true, takesTools: false, settingsFolder: "~/.t3" },
  "openai-compat": { ...EITHER, takesSignIn: false },
};

export const settingsForProtocol = (protocol: string): ProviderSettings => {
  const info = builtInFor(protocol);
  return info ? SETTINGS[info.id] : EITHER;
};
