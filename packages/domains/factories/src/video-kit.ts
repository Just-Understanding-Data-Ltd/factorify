export interface TimelineAstCue {
  readonly id: string;
  readonly localFrame: number;
  readonly kind: "enter" | "highlight" | "step" | "reveal" | "exit";
  readonly targetRef: string;
  readonly label: string;
}

export interface TimelineAstClip {
  readonly id: string;
  readonly kind: "visual" | "audio";
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly componentId?: string;
  readonly assetRef?: string;
  readonly cues?: ReadonlyArray<TimelineAstCue>;
}

export interface TimelineAst {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly durationFrames: number;
  readonly tracks: ReadonlyArray<{
    readonly id: string;
    readonly kind: "visual" | "audio" | "captions" | "overlay";
    readonly clips: ReadonlyArray<TimelineAstClip>;
  }>;
}

export const lintTimelineAst = (
  ast: TimelineAst,
  bounds: { readonly minSec: number; readonly maxSec: number },
): ReadonlyArray<string> => {
  const issues: Array<string> = [];
  const totalSec = ast.durationFrames / ast.fps;
  if (totalSec < bounds.minSec || totalSec > bounds.maxSec) {
    issues.push(`Duration ${totalSec.toFixed(1)}s outside [${bounds.minSec}s, ${bounds.maxSec}s]`);
  }
  for (const track of ast.tracks) {
    const sorted = [...track.clips].sort((a, b) => a.startFrame - b.startFrame);
    for (const [i, c] of sorted.entries()) {
      if (c.durationFrames <= 0) issues.push(`Clip ${c.id} has non-positive duration`);
      if (c.startFrame + c.durationFrames > ast.durationFrames) {
        issues.push(`Clip ${c.id} exceeds timeline durationFrames`);
      }
      const prev = i > 0 ? sorted[i - 1] : undefined;
      if (prev && c.startFrame < prev.startFrame + prev.durationFrames) {
        issues.push(`Track ${track.id} has overlapping clips: ${prev.id} and ${c.id}`);
      }
    }
  }
  return issues;
};

// Domain Primitive 1: LastFrame / FirstFrame Stitching (continuous multi-take lip-sync)
export interface StitchSegmentInput {
  readonly id: string;
  readonly lastFrameScore0to10: number | null;
  readonly lastFrameSevereArtefact: boolean;
  readonly closedMouthFrameIndex: number | null;
  readonly currentSeed: number;
}

export interface StitchDecision {
  readonly segmentId: string;
  readonly cutMode: "chain" | "rest-pose-join" | "retry-seed";
  readonly nextSeed: number;
  readonly reason: string;
}

export const planLastFrameFirstFrameStitch = (
  seg: StitchSegmentInput,
  minQualityScore = 6,
): StitchDecision => {
  if (seg.lastFrameSevereArtefact || (seg.lastFrameScore0to10 !== null && seg.lastFrameScore0to10 < minQualityScore)) {
    return {
      segmentId: seg.id,
      cutMode: "retry-seed",
      nextSeed: seg.currentSeed + 1,
      reason: `Last frame failed quality gate (score=${seg.lastFrameScore0to10}, severe=${seg.lastFrameSevereArtefact}); retrying seed ${seg.currentSeed + 1}`,
    };
  }
  if (seg.lastFrameScore0to10 !== null && seg.lastFrameScore0to10 >= minQualityScore) {
    return {
      segmentId: seg.id,
      cutMode: "chain",
      nextSeed: seg.currentSeed,
      reason: `Last frame clean (${seg.lastFrameScore0to10}/10); chaining directly as next clip first frame`,
    };
  }
  return {
    segmentId: seg.id,
    cutMode: "rest-pose-join",
    nextSeed: seg.currentSeed,
    reason:
      seg.closedMouthFrameIndex !== null
        ? `Using closed-mouth rest frame #${seg.closedMouthFrameIndex} for clean join`
        : "Falling back to rest-pose join",
  };
};

// Domain Primitive 2: ElevenLabs Request Stitching (prosody continuity across narration beats)
export interface ElevenLabsBeat {
  readonly beatId: string;
  readonly text: string;
}

export interface ElevenLabsStitchedRequest {
  readonly beatId: string;
  readonly text: string;
  readonly previousText?: string;
  readonly nextText?: string;
  readonly previousRequestIds: ReadonlyArray<string>;
}

export const buildElevenLabsStitchedRequest = (
  beats: ReadonlyArray<ElevenLabsBeat>,
  index: number,
  priorRequestIds: ReadonlyArray<string>,
  windowSize = 3,
): ElevenLabsStitchedRequest | undefined => {
  const current = beats[index];
  if (!current) return undefined;
  const prev = index > 0 ? beats[index - 1] : undefined;
  const next = index + 1 < beats.length ? beats[index + 1] : undefined;
  return {
    beatId: current.beatId,
    text: current.text,
    ...(prev ? { previousText: prev.text } : {}),
    ...(next ? { nextText: next.text } : {}),
    previousRequestIds: priorRequestIds.slice(-windowSize),
  };
};

