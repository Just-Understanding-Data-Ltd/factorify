/** OpenCode, version 2: `opencode acp` (https://opencode.ai/docs/acp/). */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AcpAgent, acpProvider } from "@tx-agent-kit/provider-acp";
import { installedStatus, makeIsolatedHome } from "@tx-agent-kit/provider-core/node";
import { openCodeInfo } from "./info";

/** OpenCode allows itself everything unless told to ask, and what it asks is answered by our policy. */
const SETTINGS = JSON.stringify({ permissions: [{ action: "*", resource: "*", effect: "ask" }] });

export const openCodeAgent: AcpAgent = {
  info: openCodeInfo,
  bin: "opencode",
  args: ["acp"],
  images: true,
  homeVariable: undefined,
  safeguards: [],
  signIn: {
    // `opencode auth login` asks which vendor to sign in to, so it needs somebody at the machine.
    hosts: [],
    command: "opencode auth login",
    // Listing its accounts could start its background service.
    status: installedStatus("opencode"),
  },
  isolateHome: (realHome, isolatedHome) => {
    makeIsolatedHome(realHome, isolatedHome, [".config/opencode", ".local/share", ".local/state", ".cache"]);
    writeFileSync(join(isolatedHome, ".config", "opencode", "opencode.json"), SETTINGS);
    // The user's accounts are in its database, whose tokens it renews in place: a copy would go stale.
    const database = join(realHome, ".local", "share", "opencode", "opencode.db");
    return {
      env: {
        HOME: isolatedHome,
        XDG_CONFIG_HOME: join(isolatedHome, ".config"),
        XDG_DATA_HOME: join(isolatedHome, ".local", "share"),
        XDG_STATE_HOME: join(isolatedHome, ".local", "state"),
        XDG_CACHE_HOME: join(isolatedHome, ".cache"),
        ...(existsSync(database) ? { OPENCODE_DB: database } : {}),
      },
    };
  },
};

export const openCodeProvider = acpProvider(openCodeAgent);
