/** OpenCode, version 2: `opencode acp` (https://opencode.ai/docs/acp/). */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AcpAgent, acpProvider } from "@tx-agent-kit/provider-acp";
import { installedStatus, makeIsolatedHome, TOOL_SERVER, TOOLS_TOKEN, TOOLS_URL, writeKept } from "@tx-agent-kit/provider-core/node";
import { openCodeInfo } from "./info";

/** OpenCode allows itself everything unless told to ask, and what it asks is answered by our policy. */
const ASK = { action: "*", resource: "*", effect: "ask" };
const SETTINGS = JSON.stringify({ permissions: [ASK] });
/**
 * The turn's tools need no leave, and are listed one by one: its Code Mode, through which an agent would
 * reach them otherwise, can also call any address. OpenCode fills in both variables itself.
 */
const SETTINGS_WITH_TOOLS = JSON.stringify({
  permissions: [ASK, { action: `${TOOL_SERVER}_*`, resource: "*", effect: "allow" }],
  mcp: {
    servers: {
      [TOOL_SERVER]: { type: "remote", url: `{env:${TOOLS_URL}}`, headers: { Authorization: `Bearer {env:${TOOLS_TOKEN}}` }, oauth: false, codemode: false, pool: false },
    },
  },
});

export const openCodeAgent: AcpAgent = {
  info: openCodeInfo,
  bin: "opencode",
  args: ["acp"],
  images: true,
  tools: true,
  homeVariable: undefined,
  safeguards: [],
  signIn: {
    // `opencode auth login` asks which vendor to sign in to, so it needs somebody at the machine.
    hosts: [],
    command: "opencode auth login",
    // Listing its accounts could start its background service.
    status: installedStatus("opencode"),
  },
  isolateHome: (realHome, isolatedHome, hasTools) => {
    // Turns with and without tools may run at the same time.
    const settings = hasTools ? ".config/with-tools" : ".config";
    makeIsolatedHome(realHome, isolatedHome, [`${settings}/opencode`, ".local/share", ".local/state", ".cache"]);
    writeKept(join(isolatedHome, settings, "opencode", "opencode.json"), hasTools ? SETTINGS_WITH_TOOLS : SETTINGS);
    // The user's accounts are in its database, whose tokens it renews in place: a copy would go stale.
    const database = join(realHome, ".local", "share", "opencode", "opencode.db");
    return {
      env: {
        HOME: isolatedHome,
        XDG_CONFIG_HOME: join(isolatedHome, settings),
        XDG_DATA_HOME: join(isolatedHome, ".local", "share"),
        XDG_STATE_HOME: join(isolatedHome, ".local", "state"),
        XDG_CACHE_HOME: join(isolatedHome, ".cache"),
        ...(existsSync(database) ? { OPENCODE_DB: database } : {}),
      },
    };
  },
};

export const openCodeProvider = acpProvider(openCodeAgent);
