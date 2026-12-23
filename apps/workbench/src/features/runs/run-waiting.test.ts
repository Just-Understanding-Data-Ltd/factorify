import type { Finding } from "@factorify/application/control-plane/schemas";
import type { RunEntry } from "@factorify/sdk/protocol";
import { describe, expect, it } from "vitest";
import { entry } from "../../testing/fixtures";
import { describeWaits } from "./run-waiting";

describe("what a run waits for", () => {
  const waits = (entries: ReadonlyArray<RunEntry>, status: string, findings: ReadonlyArray<Finding> = []) =>
    describeWaits({ status }, { entries, findings });

  it("names each wait in words", () => {
    const entries = [
      entry("draft", 1, 2),
      entry("approve", 3, null, { kind: "review", status: "waiting" }),
      entry("cooldown", 4, null, { kind: "timer", status: "waiting", wakeAt: "2026-12-21T10:30:00Z" }),
      entry("reply", 5, null, { kind: "signal", status: "waiting" }),
      entry("clip", 6, null, { kind: "child", status: "waiting", childRunId: "run_2" }),
    ];
    const [review, timer, signal, child, ...rest] = waits(entries, "sleeping").map(({ text }) => text);
    expect(review).toBe("A review: approve");
    expect(timer).toMatch(/^The timer cooldown, until \w+ .*\d+:30:00/);
    expect(signal).toBe("The signal reply");
    expect(child).toBe("The child run clip (run_2)");
    expect(rest).toEqual([]);
  });

  it("says what keeps a queued run from starting as its diagnosis does, and what a person has to do about it", () => {
    const reply = entry("reply", 1, null, { kind: "signal", status: "waiting" });
    expect(
      waits([reply], "queued", [
        { code: "queue_paused", text: 'Its queue "default" is paused.', todo: "Resume it: pnpm factorify cp queues.resume --queueId default" },
        { code: "queued_behind", text: "2 runs are ahead of it." },
      ]),
    ).toEqual([
      { text: "The signal reply", stuck: false, entryName: "reply" },
      { text: 'Its queue "default" is paused. Resume it: pnpm factorify cp queues.resume --queueId default', stuck: true },
      { text: "2 runs are ahead of it.", stuck: false },
    ]);
  });

  it("says nothing of a queued run that the next worker takes", () => {
    expect(waits([], "queued", [{ code: "next_in_line", text: "Nothing is in its way: the next worker that asks for work takes it." }])).toEqual([]);
  });

  it("shows a running run's waits, and nothing once it is over", () => {
    const reply = entry("reply", 1, null, { kind: "signal", status: "waiting" });
    expect(waits([reply], "running")).toHaveLength(1);
    for (const status of ["passed", "failed", "cancelled"]) expect(waits([reply], status), status).toEqual([]);
  });
});
