/** What a person writes to an agent: the draft, what is sent of it, and why nobody answers any more. */
import { AgentProtocolSchema, AttachmentRefSchema, PROPOSAL_FACTORY_ID, SUPERVISOR_FACTORY_ID } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { parseJsonSafe } from "@wb/lib/format";
import type { RunRow } from "@wb/lib/types";

export const DraftSchema = Schema.Struct({
  text: Schema.String,
  files: Schema.Array(AttachmentRefSchema),
  /** The agent that a person picked to answer. Without one it is the conversation's own. */
  protocol: Schema.NullOr(AgentProtocolSchema),
  /** The message goes into a copy, of all that was said or of what was said up to an answer. The original stays as it is. */
  copy: Schema.NullOr(
    Schema.Struct({ sessionId: Schema.String, after: Schema.NullOr(Schema.Struct({ turnIndex: Schema.Number, at: Schema.String })) }),
  ),
});
export type Draft = typeof DraftSchema.Type;

export const emptyDraft: Draft = { text: "", files: [], protocol: null, copy: null };

export const isBlank = ({ text, files }: Pick<Draft, "text" | "files">): boolean => text.trim() === "" && files.length === 0;

/** What the control plane is asked to do with a draft. It takes the conversation's own agent when none is named. */
export const messageOf = ({ text, files, protocol, copy }: Draft, to: { readonly runId: string; readonly stageId: string; readonly sessionId: string | null }) => {
  const prompt = text.trim();
  const sessionId = copy?.sessionId ?? to.sessionId;
  return {
    runId: to.runId,
    ...(to.stageId === "" ? {} : { fromStage: to.stageId }),
    invalidateDownstream: true,
    mode: copy === null ? ("resume" as const) : ("fork" as const),
    ...(sessionId === null ? {} : { sessionId }),
    ...(prompt === "" ? {} : { prompt }),
    ...(files.length === 0 ? {} : { attachmentIds: files.map(({ artifactId }) => artifactId) }),
    ...(protocol === null ? {} : { protocol }),
    ...(copy === null || copy.after === null ? {} : { forkFromTurn: copy.after.turnIndex }),
  };
};

/** Why nobody answers in the conversations of a run any more, or null while somebody does. A run is `older` when it is from before workflows were code. */
export const whyClosed = (run: Pick<RunRow, "history_pruned_at" | "factory_id">, older: boolean): string | null => {
  if (run.history_pruned_at != null) return "The history of this run was deleted, so it cannot be resumed. Queue its input again as a new run.";
  if (older) return "This run is of an older kind that no agent can go on with. Queue its input again as a new run.";
  if (run.factory_id === PROPOSAL_FACTORY_ID) return "A proposal is made only once, so this conversation ends here. Ask for a new one instead.";
  if (run.factory_id === SUPERVISOR_FACTORY_ID) return "A supervisor goes on with this conversation the next time it looks. To tell it something, send a message with \"Look now\" on the page of its factory.";
  return null;
};

const LaunchManifest = Schema.Struct({ payload: Schema.Struct({ factoryId: Schema.String }) });

/** The factory that a run was started to look after, or null when it was started for something else. */
export const lookedAfter = ({ factory_id, manifest_json }: Pick<RunRow, "factory_id" | "manifest_json">): string | null =>
  factory_id === SUPERVISOR_FACTORY_ID ? (parseJsonSafe(Schema.NullOr(LaunchManifest), manifest_json, null)?.payload.factoryId ?? null) : null;
