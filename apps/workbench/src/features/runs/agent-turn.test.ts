import { describe, expect, it } from "vitest";
import { turnProtocolField } from "./agent-turn";

describe("agent drawer protocol", () => {
  // The drawer always sent its default claude-agent-rpc, so forking a codex session created a
  // claude session under a codex parent, with the turn index taken from the codex thread.
  it("sends a protocol only when the operator picked one", () => {
    expect(turnProtocolField({ protocol: "claude-agent-rpc", protocolChosen: false })).toEqual({});
    expect(turnProtocolField({ protocol: "pi-rpc", protocolChosen: true })).toEqual({ protocol: "pi-rpc" });
  });
});
