/** GEPA from runs that went wrong to an arm that does better, on a real control plane with a real worker. */
import { readJson } from "@factorify/control-plane/test-http";
import { Agent, agent, judge, workflow } from "@tx-agent-kit/sdk";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { e2e, linesOf } from "./testing";

const { pluginOf, openLab, fakeClaude } = e2e();

const Bandits = Schema.Struct({
  arms: Schema.Array(Schema.Struct({ id: Schema.String, slug: Schema.String, status: Schema.String, parent_arm_id: Schema.NullOr(Schema.String), trials: Schema.Number })),
});
const Asked = Schema.Struct({ runId: Schema.String, notice: Schema.NullOr(Schema.String) });

const Writer = Agent("writer", { instructions: "Write in Markdown." });
const Critic = Agent("critic");
/** A draft, and a judge that only passes one that leads with its point. */
const note = workflow("note", { version: 1, input: Schema.Struct({ topic: Schema.String }) }, ({ topic }) =>
  Effect.gen(function* () {
    const draft = yield* agent("draft", { agent: Writer, prompt: `Write about ${topic}` });
    yield* judge("check", { agent: Critic, by: "criterion", prompt: `Judge this: ${draft.value}` });
    return draft.value;
  }),
);

const criteria = [
  { id: "lead", label: "Leads with its point", weight: 1, hardBlocker: true },
  { id: "short", label: "Is short", weight: 1, hardBlocker: false },
];

describe("GEPA, end to end", () => {
  // @spec INV-GEPA-001, INV-GEPA-002, INV-GEPA-003
  it("learns from runs that went wrong, proposes a candidate, and the next run gets its instructions once it is active", async () => {
    const asked = fakeClaude(`
      if (asked.includes("You improve the instructions")) return JSON.stringify({ diagnosis: "The point comes last", instructions: "Write in Markdown. Lead with the point." });
      if (asked.includes("Judge this")) {
        const passed = asked.includes("Point first");
        return JSON.stringify({ criteria: [{ id: "lead", score: passed ? 95 : 90, passed, evidence: passed ? "It does" : "The point comes last" }, { id: "short", score: 95, passed: true, evidence: "" }] });
      }
      return asked.includes("Lead with the point") ? "Point first" : "Point last";
    `);
    const lab = await openLab(pluginOf({ id: "notes", workflow: note, approvalMode: "auto_approve", agents: [Writer, Critic], criteria, improve: { agents: ["writer"], keep: ["Never name a source"] } }), {
      config: "[retry]\ninitial_interval_sec = 0\n\n[gepa]\nenabled = true\n",
    });
    const arms = async () => (await readJson(fetch(`${lab.base}/v1/bandits?factoryId=notes`), Bandits)).arms;
    await lab.post("/v1/bandits/arms", { factoryId: "notes", slug: "plain", configJson: "{}" });
    // The worker is given the vertical's own workflow and nothing else.
    await lab.work("desk", { workflows: [note], queues: { agent: 1 } });
    await lab.push("notes", "run_one", { topic: "tides" });
    await lab.until("run_one", "failed");

    const { runId, notice } = await readJson(
      fetch(`${lab.base}/v1/bandits/gepa/trigger`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ factoryId: "notes" }) }),
      Asked,
    );
    expect(notice).toBeNull();
    await lab.until(runId, "passed");
    await vi.waitFor(async () => expect(await arms()).toHaveLength(2), { timeout: 20_000 });
    const all = await arms();
    const plain = all.find(({ slug }) => slug === "plain");
    const candidate = all.find(({ slug }) => slug !== "plain");
    expect(plain).toMatchObject({ status: "active", trials: 1 });
    expect(candidate).toMatchObject({ status: "candidate", parent_arm_id: plain?.id, trials: 0 });
    const question = linesOf(asked).find((line) => line.includes("You improve the instructions"));
    // The score was high enough: a hard blocker turned it down.
    for (const part of ["Write in Markdown.", "Never name a source", "Leads with its point", "stopped by a hard blocker", "lead (90): The point comes last", "Point last"]) expect(question).toContain(part);

    // Nobody uses it yet.
    await lab.push("notes", "run_two", { topic: "moons" });
    await lab.until("run_two", "failed");

    await lab.post(`/v1/bandits/${candidate?.id}/status`, { status: "active" });
    await lab.post(`/v1/bandits/${plain?.id}/status`, { status: "retired" });
    await lab.push("notes", "run_three", { topic: "stars" });
    await lab.until("run_three", "passed");
    expect(linesOf(asked).find((line) => line.includes("Write about stars"))).toContain("Lead with the point.");
    expect((await arms()).find(({ id }) => id === candidate?.id)).toMatchObject({ trials: 1 });
  }, 60_000);
});
