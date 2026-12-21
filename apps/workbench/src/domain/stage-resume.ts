export interface StageResumeDraft {
  readonly resuming: boolean;
  readonly resumeNote: string;
  readonly nodeInputsJson: string;
}

export interface StageResumeRequest {
  readonly runId: string;
  readonly fromStage: string;
  readonly invalidateDownstream: true;
  readonly note?: string;
  readonly nodeInputsJson?: string;
}

/**
 * The resume a run page sends for a stage, or null while one is already pending. Only the DAG
 * tab's own button sends that tab's note and node inputs; a quick resume from the Compact tab
 * never picks up a draft the operator left there.
 */
export const stageResumeRequest = (params: {
  readonly runId: string;
  readonly stageId: string;
  readonly draft: StageResumeDraft;
  readonly source: "dag" | "quick";
}): StageResumeRequest | null => {
  if (params.draft.resuming) return null;
  const note = params.source === "dag" ? params.draft.resumeNote.trim() : "";
  const nodeInputsJson = params.source === "dag" ? params.draft.nodeInputsJson.trim() : "";
  return {
    runId: params.runId,
    fromStage: params.stageId,
    invalidateDownstream: true,
    ...(note ? { note } : {}),
    ...(nodeInputsJson ? { nodeInputsJson } : {}),
  };
};
