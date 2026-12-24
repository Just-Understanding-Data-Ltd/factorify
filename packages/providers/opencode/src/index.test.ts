import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { acpSetting, acpStandIn, describeProvider, tryTurn, turnRequest } from "@factorify/provider-testing";
import { Effect, Schema } from "effect";
import { openCodeAgent, openCodeProvider } from "./index";

const standIn = acpStandIn({
  capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
});

describeProvider(openCodeProvider, standIn, acpSetting);

describe("OpenCode", { timeout: 30_000 }, () => {
  it("is told to ask before it does anything, in settings of its own", () => {
    const { home, isolatedHome } = turnRequest().host;
    const { env } = openCodeAgent.isolateHome?.(home, isolatedHome, false) ?? expect.unreachable();
    expect(readFileSync(join(env["XDG_CONFIG_HOME"] ?? "", "opencode", "opencode.json"), "utf8")).toBe('{"permissions":[{"action":"*","resource":"*","effect":"ask"}]}');
    expect(env).not.toHaveProperty("OPENCODE_DB");
    expect(existsSync(join(home, ".config"))).toBe(false);
  });

  // @spec INV-WF-057
  it("is allowed the turn's tools and nothing more, and no file holds their token", () => {
    const { home, isolatedHome } = turnRequest().host;
    const settings = (hasTools: boolean) => {
      const { env } = openCodeAgent.isolateHome?.(home, isolatedHome, hasTools) ?? expect.unreachable();
      return readFileSync(join(env["XDG_CONFIG_HOME"] ?? "", "opencode", "opencode.json"), "utf8");
    };
    expect(Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(settings(true))).toEqual({
      permissions: [
        { action: "*", resource: "*", effect: "ask" },
        { action: "factorify_*", resource: "*", effect: "allow" },
      ],
      mcp: {
        servers: {
          factorify: {
            type: "remote",
            url: "{env:FACTORIFY_TOOLS_URL}",
            headers: { Authorization: "Bearer {env:FACTORIFY_TOOLS_TOKEN}" },
            oauth: false,
            codemode: false,
            pool: false,
          },
        },
      },
    });
    // A turn without tools may run on the same machine at the same time.
    expect(settings(false)).not.toContain("factorify");
    expect(settings(true)).toContain("factorify");
  });

  it("uses the accounts the user signed in to", () => {
    const { home, isolatedHome } = turnRequest().host;
    const data = join(home, ".local", "share", "opencode");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "opencode.db"), "accounts");
    expect(openCodeAgent.isolateHome?.(home, isolatedHome, false).env["OPENCODE_DB"]).toBe(join(data, "opencode.db"));
  });

  it.live("runs the model a turn names", () => Effect.gen(function* () {
    const trial = yield* tryTurn(openCodeProvider, standIn, "answers", { model: "opencode:vendor/model-1" });
    expect(yield* trial.run()).toMatchObject({ _tag: "Success" });
    expect(trial.seen()).toContain('"configId":"model","value":"vendor/model-1"');
  }));

  it("keeps its own keys, and needs somebody at the machine to sign in", () => {
    expect(openCodeProvider.missingSetup({ apiKey: "k" })).toContain("opencode auth login");
    expect(openCodeProvider.signIn?.login).toBeUndefined();
  });
});
