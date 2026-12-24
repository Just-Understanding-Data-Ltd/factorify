import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { turnProcess } from "@factorify/provider-core/node";
import { piAgent } from "@factorify/provider-pi";
import { Effect } from "effect";
import { describe, expect, it, onTestFinished } from "vitest";
import { AGENT_PROTOCOLS, currentProtocol, infoForProtocol, PROVIDER_CATALOG, settingsForProtocol } from "./catalog";
import { AGENT_PROVIDERS, providerById, providerForProtocol } from "./index";

describe("the built-in providers", () => {
  it("are each found by an id and a protocol of their own", () => {
    expect(new Set(PROVIDER_CATALOG.map(({ id }) => id)).size).toBe(PROVIDER_CATALOG.length);
    expect(new Set(AGENT_PROTOCOLS).size).toBe(PROVIDER_CATALOG.length);
    for (const info of PROVIDER_CATALOG) {
      expect(providerById(info.id)?.info).toEqual(info);
      expect(providerForProtocol(info.protocol)?.info).toEqual(info);
    }
    expect(AGENT_PROVIDERS.map(({ info }) => info)).toEqual(PROVIDER_CATALOG);
    expect(providerForProtocol("carrier-pigeon")).toBeUndefined();
  });

  // The workbench shows the sentence in place of a button that could only fail.
  it("each say how to sign in when nobody can start that from the workbench", () => {
    for (const { info, signIn } of AGENT_PROVIDERS) {
      expect([info.id, infoForProtocol(info.protocol)?.signInElsewhere !== undefined]).toEqual([info.id, signIn?.login === undefined]);
    }
  });

  // The workbench offers what the catalog says, and only a provider itself knows what it does with that.
  it("say whether they take the tools that a workflow lends", () => {
    for (const { info, capabilities } of AGENT_PROVIDERS) expect([info.id, settingsForProtocol(info.protocol).takesTools]).toEqual([info.id, capabilities.tools]);
  });

  it("are offered a sign-in, an API key and a settings folder where they take one, and nowhere else", () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "factorify-registry-"));
    onTestFinished(() => rmSync(isolatedHome, { recursive: true }));
    const instance = { setup: { homePath: "/elsewhere" }, host: { env: {}, home: "/home/user", isolatedHome } };
    // Nobody signs in to pi from the workbench, so one of its turns is asked instead.
    const turnOfPi = () => turnProcess(piAgent, { ...instance, turnId: "turn_1", model: "auto", prompt: "Go", workspacePath: isolatedHome, onOutput: () => undefined });
    for (const { info, missingSetup, signIn } of AGENT_PROVIDERS) {
      const { takesApiKey, takesSignIn, settingsFolder } = settingsForProtocol(info.protocol);
      expect([info.id, takesApiKey, takesSignIn]).toEqual([info.id, missingSetup({ apiKey: "a-key" }) === undefined, signIn !== undefined]);
      // T3 Code has no program that Factorify starts: its own tests give it another folder.
      if (info.id === "t3") continue;
      const program = info.id === "pi" ? turnOfPi() : signIn?.login?.(instance.setup, instance.host);
      expect([info.id, settingsFolder !== undefined]).toEqual([info.id, Object.values(program?.env ?? {}).includes("/elsewhere")]);
    }
    expect(settingsForProtocol("t3-mcp").settingsFolder).toBe("~/.t3");
    // One that this version does not know may take either.
    expect(settingsForProtocol("carrier-pigeon")).toEqual({ takesApiKey: true, takesSignIn: true, takesTools: true });
  });

  // Databases hold these. Changing one would leave its sessions and keys without a provider.
  it("keep the names that databases, factories and older workers know them by", () => {
    const named = [
      ["claude", "claude-agent-rpc"],
      ["codex", "codex-app-server"],
      ["agy", "acp"],
      ["pi", "pi-rpc"],
      ["openai-compat", "openai-compat"],
      // What the SDK turns an agent with type "t3" into.
      ["t3", "t3-mcp"],
    ] as const;
    for (const [id, protocol] of named) expect(providerForProtocol(protocol)?.info.id).toBe(id);
    expect(currentProtocol("acp")).toBe("agy-stream-json");
    expect(currentProtocol("cursor-acp")).toBe("cursor-acp");
  });

  // Workers list the models of every agent they find, so a test that starts one must find none:
  // it would run the developer's own agents with copies of the developer's own sign-ins.
  it("are not found by tests, whatever is installed on the machine", async () => {
    const host = { env: process.env, home: homedir(), isolatedHome: tmpdir() };
    const programs = AGENT_PROVIDERS.filter(({ info }) => info.id !== "openai-compat");
    for (const provider of programs) {
      expect([provider.info.id, await Effect.runPromise(provider.isPresent({ setup: {}, host }))]).toEqual([provider.info.id, false]);
      if (provider.signIn) expect((await Effect.runPromise(provider.signIn.status(host))).oauthStatus, provider.info.id).not.toBe("authenticated");
    }
    expect(readdirSync(homedir())).toEqual([]);
    expect(process.env["T3CODE_HOME"]).toBeUndefined();
  });
});
