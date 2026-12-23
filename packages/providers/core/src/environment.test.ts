import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { agentEnvironment, programSignIn } from "./environment";

describe("a settings folder of its own", () => {
  const host = { env: { HOME: "/home/user" }, home: "/home/user", isolatedHome: "/isolated" };
  const signIn = programSignIn("agent", "AGENT_HOME", { loginArgs: ["login"], hosts: [], command: "agent login", status: () => Effect.die("nobody asks") });

  // Whoever writes it is at the workbench, and cannot know the home of the account that runs the worker.
  it.each([
    ["~/.agent-work", "/home/user/.agent-work"],
    ["~", "/home/user"],
    ["/srv/agent", "/srv/agent"],
    ["/srv/~/agent", "/srv/~/agent"],
    ["~grace/.agent", "~grace/.agent"],
  ])("written as %s is %s, in a turn and in a sign-in", (homePath, folder) => {
    expect(agentEnvironment({ homeVariable: "AGENT_HOME", apiKeyEnv: () => ({}) }, { homePath }, host.env, undefined)["AGENT_HOME"]).toBe(folder);
    expect(signIn.login?.({ homePath }, host).env["AGENT_HOME"]).toBe(folder);
  });
});
