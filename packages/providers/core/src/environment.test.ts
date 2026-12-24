import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { agentEnvironment, installedStatus, programSignIn } from "./environment";

const host = { env: { HOME: "/home/user" }, home: "/home/user", isolatedHome: "/isolated" };

describe("a settings folder of its own", () => {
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

// This stands beside the agent's name in a list, so it does not name the program again.
it.live("says which version is there of an agent that cannot tell who is signed in", () => Effect.gen(function* () {
  const status = installedStatus(host, () => Effect.succeed({ code: 0, stdout: "1.4.2\n", stderr: "" }));
  expect(yield* status).toEqual({ oauthStatus: "unknown", oauthAccount: "version 1.4.2, sign-in not checked" });
}));
