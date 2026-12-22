import { describe, expect, it } from "vitest";
import {
  lintTimelineAst,
  planLastFrameFirstFrameStitch,
} from "./video-kit";

describe("First-Factory Video Kit Primitives (TimelineAST, LastFrame/FirstFrame)", () => {
  it("validates TimelineAST duration and clip overlaps before rendering", () => {
    const clean = lintTimelineAst(
      {
        schemaVersion: 1,
        id: "short-1",
        fps: 30,
        width: 1080,
        height: 1920,
        durationFrames: 900,
        tracks: [
          {
            id: "visual",
            kind: "visual",
            clips: [
              { id: "intro", kind: "visual", startFrame: 0, durationFrames: 150, componentId: "PresenterIntro" },
              { id: "board", kind: "visual", startFrame: 150, durationFrames: 750, componentId: "MathsBoard" },
            ],
          },
        ],
      },
      { minSec: 20, maxSec: 60 },
    );
    expect(clean).toEqual([]);

    const overlap = lintTimelineAst(
      {
        schemaVersion: 1,
        id: "short-bad",
        fps: 30,
        width: 1080,
        height: 1920,
        durationFrames: 900,
        tracks: [
          {
            id: "visual",
            kind: "visual",
            clips: [
              { id: "a", kind: "visual", startFrame: 0, durationFrames: 200 },
              { id: "b", kind: "visual", startFrame: 150, durationFrames: 200 },
            ],
          },
        ],
      },
      { minSec: 20, maxSec: 60 },
    );
    expect(overlap[0]).toContain("overlapping clips");
  });

  it("plans LastFrame/FirstFrame chaining vs seed+1 retry", () => {
    const chain = planLastFrameFirstFrameStitch({
      id: "seg-0",
      lastFrameScore0to10: 8.5,
      lastFrameSevereArtefact: false,
      closedMouthFrameIndex: 112,
      currentSeed: 1,
    });
    expect(chain.cutMode).toBe("chain");

    const retry = planLastFrameFirstFrameStitch({
      id: "seg-1",
      lastFrameScore0to10: 4.0,
      lastFrameSevereArtefact: true,
      closedMouthFrameIndex: null,
      currentSeed: 1,
    });
    expect(retry.cutMode).toBe("retry-seed");
    expect(retry.nextSeed).toBe(2);
  });
});
