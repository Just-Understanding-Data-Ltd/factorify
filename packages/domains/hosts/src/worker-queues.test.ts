import { describe, expect, it } from "vitest";
import { parseWorkerQueues, readWorkerQueues, workerQueue, workerQueueText } from "./worker-queues";

describe("the settings of worker queues", () => {
  const film = { name: "film", slots: 2, resource: "gpu", memoryGb: 20 };
  const agent = { name: "agent", slots: 4, resource: "provider" };
  const render = { name: "render", slots: 3, resource: "general" };

  it("are the same from code and from text", () => {
    expect(readWorkerQueues({ film: { slots: 2, resource: "gpu", memoryGb: 20 }, agent: 4, render: { slots: 3, resource: "general" } })).toEqual({ ok: true, queues: [film, agent, render] });
    const parsed = parseWorkerQueues("film=2@gpu:20gb, agent=4,render=3@general");
    expect(parsed.ok && readWorkerQueues(parsed.settings)).toEqual({ ok: true, queues: [film, agent, render] });
    expect([workerQueue("film", { slots: 2, resource: "gpu", memoryGb: 20 }), workerQueue("agent", 4)].map(workerQueueText)).toEqual(["film=2@gpu:20gb", "agent=4@provider"]);
  });

  it.each([
    ["gpu", "gpu"],
    ["gpu:heavy", "gpu"],
    ["agent", "provider"],
    ["agent-bridge", "provider"],
    ["agent:claude", "provider"],
    ["media:elevenlabs", "provider"],
    ["render", "general"],
    ["ffmpeg", "general"],
  ])("say what %s uses up by its name: %s", (name, resource) => {
    expect(workerQueue(name, 1).resource).toBe(resource);
  });

  it.each(["gpu", "gpu=two", "gpu=1,gpu=2", "gpu=1@", "gpu=1@cpu", "gpu=1@gpu:20", "gpu=1@gpu:lots"])("are refused as the text %j", (text) => {
    expect(parseWorkerQueues(text).ok).toBe(false);
  });

  it.each([{}, { gpu: 0 }, { gpu: 1.5 }, { "g pu": 1 }, { gpu: { slots: 1, memoryGb: 0 } }, { gpu: { slots: 1, memoryGb: Number.NaN } }])("are refused as %j", (settings) => {
    expect(readWorkerQueues(settings).ok).toBe(false);
  });
});
