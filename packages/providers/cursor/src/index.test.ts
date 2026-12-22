import { acpSetting, acpStandIn, describeProvider, tryTurn } from "@tx-agent-kit/provider-testing";
import { describe, expect, it } from "vitest";
import { cursorProvider, readStatus } from "./index";

const modes = (...ids: ReadonlyArray<string>) => ({ modes: { currentModeId: "agent", availableModes: ids.map((id) => ({ id, name: id })) } });
const standIn = acpStandIn({ session: modes("agent", "plan", "ask"), wantsAuthentication: true });

describeProvider(cursorProvider, standIn, acpSetting);

describe("Cursor", () => {
  it("names its sign-in when asked, and works in the mode that changes nothing", async () => {
    const trial = await tryTurn(cursorProvider, standIn, "answers", { env: { CURSOR_API_KEY: "the-host-s" } });
    expect(await trial.run()).toMatchObject({ _tag: "Success" });
    expect(trial.seen()).toContain('"methodId":"cursor_login"');
    expect(trial.seen()).toMatch(/"session\/set_mode","params":\{"sessionId":"conv-new","modeId":"ask"\}[^]*"session\/prompt"/);
    expect(trial.seen()).not.toContain("the-host-s");
  });

  it("does not run in a version that has no such mode", async () => {
    const trial = await tryTurn(cursorProvider, acpStandIn({ session: modes("agent") }), "answers");
    expect(await trial.run()).toMatchObject({ failure: { reason: "failed", message: expect.stringContaining("mode: ask") } });
    expect(trial.seen()).not.toContain("session/prompt");
  });

  it("reads who is signed in from its status", () => {
    expect(readStatus("\n ✓ Logged in as dev@example.com\n")).toEqual({ oauthStatus: "authenticated", oauthAccount: "dev@example.com" });
    expect(readStatus("Not logged in")).toEqual({ oauthStatus: "unauthenticated", oauthAccount: null });
    expect(readStatus("Login successful!\nLogged in (unable to fetch user details)")).toEqual({ oauthStatus: "unknown", oauthAccount: null });
  });
});
