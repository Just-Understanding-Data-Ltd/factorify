import { join } from "node:path";
import { ANSWER, GIVEN_TOOL, program, type Scene, SOMETHING_BROKE, type StandIn } from "@factorify/provider-testing";
import type { CodexErrorInfo } from "./generated/v2/CodexErrorInfo";
import type { GetAccountRateLimitsResponse } from "./generated/v2/GetAccountRateLimitsResponse";
import type { Model } from "./generated/v2/Model";
import type { RateLimitSnapshot } from "./generated/v2/RateLimitSnapshot";
import type { ThreadItem } from "./generated/v2/ThreadItem";
import type { TokenUsageBreakdown } from "./generated/v2/TokenUsageBreakdown";
import type { TurnError } from "./generated/v2/TurnError";
import type { CodexPlan } from "./fake-app-server/plan";

const model = (id: string, changes: Partial<Model>): Model => ({
  id,
  model: id,
  upgrade: null,
  upgradeInfo: null,
  availabilityNux: null,
  displayName: id,
  description: "",
  modelSpecialty: null,
  hidden: false,
  supportedReasoningEfforts: [],
  defaultReasoningEffort: "medium",
  inputModalities: ["text"],
  supportsPersonality: false,
  multiAgentVersion: null,
  additionalSpeedTiers: [],
  serviceTiers: [],
  defaultServiceTier: null,
  availableAccessPrograms: null,
  isDefault: false,
  ...changes,
});
const levels = (...efforts: ReadonlyArray<string>) => efforts.map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} effort` }));

/** What is used of the limits with one id. */
export const usedOf = (limitId: string | null, windows: Partial<Pick<RateLimitSnapshot, "primary" | "secondary">>): RateLimitSnapshot => ({
  limitId,
  limitName: null,
  normalModelSlug: null,
  primary: null,
  secondary: null,
  credits: null,
  individualLimit: null,
  spendControlReached: null,
  planType: "pro",
  rateLimitReachedType: null,
  ...windows,
});
export const limitsAnswer = (
  rateLimits: RateLimitSnapshot,
  rateLimitsByLimitId: GetAccountRateLimitsResponse["rateLimitsByLimitId"] = null,
): GetAccountRateLimitsResponse => ({
  ordinaryUsageAllowed: true,
  rateLimits,
  rateLimitsByLimitId,
  rateLimitResetCredits: null,
  accountId: null,
  rateLimitUpsell: null,
});

export const errorOf = (message: string, codexErrorInfo: CodexErrorInfo | null = null, additionalDetails: string | null = null): TurnError => ({
  message,
  codexErrorInfo,
  additionalDetails,
  misalignment: null,
});
const failsWith = (error: TurnError): Partial<CodexPlan> => ({
  notices: [{ method: "error", params: { error, willRetry: false } }],
  ends: { status: "failed", error },
});

export const message = (text: string, id = "msg_1"): ThreadItem => ({
  type: "agentMessage",
  id,
  text,
  moderation: null,
  phase: null,
  memoryCitation: null,
  delivery: null,
  questions: null,
  fileEnvironment: null,
});
export const command = (exitCode: number | null, aggregatedOutput: string | null): ThreadItem => ({
  type: "commandExecution",
  id: "call_1",
  pluginId: null,
  scriptPath: null,
  command: "ls",
  cwd: "/",
  processId: null,
  source: "agent",
  status: exitCode === null ? "inProgress" : exitCode === 0 ? "completed" : "failed",
  commandActions: [],
  aggregatedOutput,
  exitCode,
  durationMs: null,
});
type Counts = readonly [input: number, cached: number, output: number, written?: number];
const countsOf = ([inputTokens, cachedInputTokens, outputTokens, cacheWriteInputTokens = 0]: Counts): TokenUsageBreakdown =>
  ({ totalTokens: inputTokens + outputTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens: 0 });
/** What a conversation has come to by now, of which the last answer of its model used `last`. */
export const tokensSoFar = (total: Counts, last: Counts): CodexPlan["notices"][number] =>
  ({ method: "thread/tokenUsage/updated", params: { tokenUsage: { total: countsOf(total), last: countsOf(last), modelContextWindow: 258_400 } } });
export const tokens = (...total: Counts) => tokensSoFar(total, total);
export const completed = (item: ThreadItem): CodexPlan["notices"][number] => ({ method: "item/completed", params: { item, completedAtMs: 2 } });
export const started = (item: ThreadItem): CodexPlan["notices"][number] => ({ method: "item/started", params: { item, startedAtMs: 1 } });

/** The words as they come, then the whole answer once more, as Codex sends it. */
export const ANSWERING: CodexPlan["notices"] = [
  started({ type: "reasoning", id: "rs_1", summary: [], content: [] }),
  { method: "item/reasoning/summaryTextDelta", params: { itemId: "rs_1", delta: "Saying hello", summaryIndex: 0 } },
  completed({ type: "reasoning", id: "rs_1", summary: ["Saying hello"], content: [] }),
  started(command(null, null)),
  completed(command(0, "notes.md\n")),
  started(message("")),
  { method: "item/agentMessage/delta", params: { itemId: "msg_1", delta: "Hello " } },
  { method: "item/agentMessage/delta", params: { itemId: "msg_1", delta: "there" } },
  completed(message(ANSWER)),
  tokens(24_763, 24_448, 122),
];

export const calling = (status: "inProgress" | "completed" | "failed", told: Partial<Pick<Extract<ThreadItem, { type: "mcpToolCall" }>, "result" | "error">> = {}): ThreadItem => ({
  type: "mcpToolCall",
  id: "call_2",
  server: "factorify",
  environmentId: null,
  tool: GIVEN_TOOL.name,
  status,
  arguments: GIVEN_TOOL.input,
  appContext: null,
  mcpAppUi: null,
  pluginId: null,
  readOnlyHint: null,
  result: null,
  error: null,
  durationMs: null,
  ...told,
});
export const resultOf = (text: string) => ({ content: [{ type: "text", text }], structuredContent: null, _meta: null });

const SCENES: Readonly<Record<Scene, Partial<CodexPlan>>> = {
  answers: {},
  "answers among garbage": { garbled: true },
  // The fake calls the tool, and puts what it is told in the place of ANSWER.
  "uses a tool": { notices: [started(calling("inProgress")), completed(calling("completed", { result: resultOf(ANSWER) })), completed(message(ANSWER)), tokens(10, 0, 2)] },
  fails: failsWith(errorOf(SOMETHING_BROKE)),
  "is rate limited": failsWith(errorOf("You have reached the end of your plan.", "usageLimitExceeded")),
  "is signed out": failsWith(errorOf("Your session has ended.", "unauthorized")),
  "says nothing": { notices: [] },
  hangs: { notices: ANSWERING.slice(0, 8), ends: "when interrupted", litters: true },
};

/** Stand in for Codex. `plan` is what is particular to one test. */
export const codexStandIn =
  (plan: Partial<CodexPlan> = {}) =>
  (scene: Scene, dir: string): StandIn =>
    program(dir, join(import.meta.dirname, "fake-app-server/testing.ts"), {
      ...(scene === "uses a tool" ? { tool: JSON.stringify(GIVEN_TOOL) } : {}),
      plan: JSON.stringify({
        models: [
          model("gpt-a", {
            displayName: "GPT A",
            supportedReasoningEfforts: levels("low", "medium", "ultra"),
            serviceTiers: [{ id: "priority", name: "Fast", description: "Faster, at a higher price" }],
            isDefault: true,
          }),
          model("gpt-b", { supportedReasoningEfforts: levels("low", "xhigh") }),
          model("gpt-internal", { hidden: true, supportedReasoningEfforts: levels("low") }),
        ],
        limits: limitsAnswer(usedOf(null, {})),
        refuses: {},
        sandbox: { type: "readOnly", networkAccess: false },
        notices: ANSWERING,
        hasty: false,
        asks: [],
        garbled: false,
        litters: false,
        ends: { status: "completed", error: null },
        ...SCENES[scene],
        ...plan,
      } satisfies CodexPlan),
    });
