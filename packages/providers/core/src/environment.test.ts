import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { agentEnvironment, programSignIn } from "./environment";

describe("a settings folder of its own", () => {
  const host = { env: { HOME: "/home/ada" }, home: "/home/ada", isolatedHome: "/isolated" };
  const signIn = programSignIn("agent", "AGENT_HOME", { loginArgs: ["login"], hosts: [], command: "agent login", status: () => Effect.die("nobody asks") });

  // Whoever writes it is at the workbench, and cannot know the home of the account that runs the worker.
  it.each([
    ["~/.agent-work", "/home/ada/.agent-work"],
    ["~", "/home/ada"],
    ["/srv/agent", "/srv/agent"],
    ["/srv/~/agent", "/srv/~/agent"],
    ["~grace/.agent", "~grace/.agent"],
  ])("written as %s is %s, in a turn and in a sign-in", (homePath, folder) => {
    expect(agentEnvironment({ homeVariable: "AGENT_HOME", apiKeyEnv: () => ({}) }, { homePath }, host.env, undefined)["AGENT_HOME"]).toBe(folder);
    expect(signIn.login?.({ homePath }, host).env["AGENT_HOME"]).toBe(folder);
  });
});
