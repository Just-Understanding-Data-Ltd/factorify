/** How a provider stands, said in a few words, and the machines that agents run and sign in on. */
import { infoForProtocol, settingsForProtocol } from "@factorify/provider-registry/catalog";
import { agentCapability } from "@factorify/sdk/settings";
import { Schema } from "effect";
import { parseJsonSafe } from "@wb/lib/format";
import type { ProviderCredentialView, WorkerRow } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";

/** A connected worker that takes work for agents, by what a person calls its machine. */
export const MachineSchema = Schema.Struct({
  workerId: Schema.String,
  name: Schema.String,
  /** The ids of the providers that can run there now. */
  agents: Schema.Array(Schema.String),
  lastSeenAt: Schema.String,
});
export type Machine = typeof MachineSchema.Type;

const ONE_AGENT = agentCapability("");
/** What a worker is called when nobody gave it a name. */
const NO_NAME = "Worker";

export const machinesOf = (workers: ReadonlyArray<WorkerRow>): ReadonlyArray<Machine> => {
  const connected = workers.flatMap((worker) => {
    const offers = parseJsonSafe(Schema.Array(Schema.String), worker.capabilities_json, []);
    const agents = offers.filter((offer) => offer.startsWith(ONE_AGENT)).map((offer) => offer.slice(ONE_AGENT.length));
    // Either name is that of the queue for agents of every kind.
    const isForAgents = agents.length > 0 || offers.includes("agent") || offers.includes("agent-bridge");
    return worker.status === "online" && isForAgents ? [{ worker, agents }] : [];
  });
  return connected.map(({ worker, agents }) => {
    const isUnclear = worker.name === NO_NAME || connected.some((other) => other.worker !== worker && other.worker.name === worker.name);
    return { workerId: worker.worker_id, name: isUnclear ? worker.host_slug.replace(/\.local$/, "") : worker.name, agents, lastSeenAt: worker.last_heartbeat_at };
  });
};

/** The machines that have a provider's agent: each runs this provider, or another one of the same program. */
export const machinesWith = (
  { providerId, protocol, binaryPath }: ProviderCredentialView,
  providers: ReadonlyArray<ProviderCredentialView>,
  machines: ReadonlyArray<Machine>,
): ReadonlyArray<Machine> => {
  const same = providers.filter((other) => other.protocol === protocol && other.binaryPath === binaryPath).map((other) => other.providerId);
  return machines.filter(({ agents }) => agents.some((id) => id === providerId || same.includes(id)));
};

export const StandingSchema = Schema.Struct({
  text: Schema.String,
  /**
   * `needs-you` when a person has to do something before it can be used, `off` when it is not there to be used, and
   * `unsure` when nobody can tell whether it is signed in.
   */
  state: Schema.Literals(["ready", "busy", "needs-you", "failed", "off", "unsure"]),
});
export type Standing = typeof StandingSchema.Type;

/** A worker looks for its agents every 15 seconds. After two of these it has surely looked. */
const LOOKED_AFTER_MS = 30_000;

/** The server that an address leads to. */
export const hostOf = (address: string) => (URL.canParse(address) ? new URL(address).host : address);

/** The setting that keeps a provider from running wherever its agent is installed. */
const wrongSetting = ({ protocol, authMode, hasApiKey, baseUrl }: ProviderCredentialView): string | undefined => {
  const { takesApiKey, takesSignIn } = settingsForProtocol(protocol);
  const usesKey = authMode === "api_key" && hasApiKey;
  if (usesKey && !takesApiKey) return "Remove its API key";
  if (baseUrl !== null && !infoForProtocol(protocol)?.takesBaseUrl && (usesKey || !takesApiKey)) return "Remove its base URL";
  const needsKey = takesSignIn ? authMode === "api_key" : baseUrl === null;
  return needsKey && !hasApiKey ? "No API key yet" : undefined;
};

/** Why no machine can run it, when none of them has its agent. */
const whyNowhere = (provider: ProviderCredentialView, machines: ReadonlyArray<Machine>): Standing | undefined => {
  const [first, second] = machines;
  if (first === undefined) return undefined;
  const where = second === undefined ? first.name : "any worker";
  const looksUntil = Date.parse(provider.updatedAt) + LOOKED_AFTER_MS;
  if (machines.some(({ lastSeenAt }) => Date.parse(lastSeenAt) < looksUntil)) {
    return { text: `Looking for it on ${second === undefined ? first.name : "your workers"}…`, state: "busy" };
  }
  // It is not enough that T3 Code is installed: Factorify asks the one that runs there.
  return { text: `Not ${infoForProtocol(provider.protocol)?.id === "t3" ? "running" : "installed"} on ${where}`, state: "off" };
};

/** What a person reads beside a provider's name. While no worker is connected this is what was last known of it. */
export const standingOf = (provider: ProviderCredentialView, providers: ReadonlyArray<ProviderCredentialView>, machines: ReadonlyArray<Machine>): Standing => {
  if (provider.activeOAuthFlow !== null) return { text: "Signing in…", state: "busy" };
  if (!provider.enabled) return { text: "Turned off", state: "off" };
  const wrong = wrongSetting(provider);
  if (wrong !== undefined) return { text: wrong, state: "needs-you" };
  const nowhere = machinesWith(provider, providers, machines).length > 0 ? undefined : whyNowhere(provider, machines);
  if (nowhere) return nowhere;

  const { oauthAccount: account, oauthStatus, baseUrl } = provider;
  if (provider.authMode === "api_key" && provider.hasApiKey) return { text: "Uses an API key", state: "ready" };
  if (!settingsForProtocol(provider.protocol).takesSignIn) return { text: `Uses ${hostOf(baseUrl ?? "")}`, state: "ready" };
  if (oauthStatus === "authenticated") {
    const as = account === null ? "" : account.includes("@") ? ` as ${account}` : ` (${account})`;
    return { text: `Signed in${as}`, state: "ready" };
  }
  if (provider.failedOAuthFlow) return { text: "Sign-in failed", state: "failed" };
  if (oauthStatus === "unauthenticated") return { text: "Not signed in", state: "needs-you" };
  // An agent that cannot tell says so itself. For a folder of its own nobody was asked, and it starts without an account.
  return { text: account === null ? "Sign-in not checked" : sentence(account), state: provider.homePath === null ? "unsure" : "needs-you" };
};
