/** Stands in for `codex app-server`: it speaks the same protocol and answers what a test planned. */
import { createInterface } from "node:readline";
import { answerOfTool, note, noteStart, startStubbornHelper, written } from "@factorify/provider-testing/testing";
import type { RequestId } from "../generated/RequestId.ts";
import type { ServerNotification } from "../generated/ServerNotification.ts";
import type { ThreadStartResponse } from "../generated/v2/ThreadStartResponse.ts";
import type { Turn } from "../generated/v2/Turn.ts";
import type { TurnStartResponse } from "../generated/v2/TurnStartResponse.ts";
import { decodeMessage, decodePlan, USED_BEFORE } from "./plan.ts";

noteStart();
const plan = decodePlan(written("plan") ?? "");
const GARBAGE = ["", "INFO codex starting", '{"method":', "null", "[1,2]", '{"method":"item/completed","params":{"item":7}}', '{"id":999,"result":{}}', '{"method":"of/tomorrow","params":{}}'];

const print = (text: string) => {
  if (plan.garbled) process.stdout.write(GARBAGE.map((line) => `${line}\n`).join(""));
  process.stdout.write(`${text}\n`);
};
const write = (message: object) => print(JSON.stringify(message));
const tell = (notice: ServerNotification) => write(notice);
const refuse = (id: RequestId, message: string) => write({ id, error: { code: -32600, message } });

const TURN = "turn-now";
let threadId = "conv-new";
let isReady = false;
let isResumed = false;
let unanswered = plan.asks.length;

const turnThat = (id: string, status: Turn["status"]): Turn => ({
  id,
  clientTurnId: null,
  rootTurnId: null,
  items: [],
  itemsView: "notLoaded",
  status,
  error: null,
  startedAt: 1,
  completedAt: null,
  durationMs: null,
});

const finish = (told = "Hello there") => {
  for (const { method, params } of plan.notices) {
    // What a tool told it takes the place of the answer.
    print(JSON.stringify({ method, params: { ...params, threadId, turnId: TURN } }).replaceAll("Hello there", told));
  }
  const { ends } = plan;
  if (ends === "with nonsense") write({ method: "turn/completed", params: { turn: 7 } });
  if (typeof ends === "string") return;
  if ("status" in ends) return write({ method: "turn/completed", params: { threadId, turn: { ...turnThat(TURN, "completed"), ...ends } } });
  process.stderr.write(ends.stderr);
  process.exit(ends.exitCode);
};

/**
 * What Codex tells of a conversation it opens again, and of one that an agent of its own holds: none of it is this
 * turn's. It says what one that is carried on has used, and nothing of what a copy has.
 */
const tellOfOthers = () => {
  const total = { totalTokens: USED_BEFORE, inputTokens: USED_BEFORE, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
  if (isResumed) tell({ method: "thread/tokenUsage/updated", params: { threadId, turnId: "turn-before", tokenUsage: { total, last: total, modelContextWindow: null } } });
  tell({ method: "item/agentMessage/delta", params: { threadId, turnId: "turn-before", itemId: "msg_0", delta: "An earlier answer" } });
  tell({ method: "item/agentMessage/delta", params: { threadId: "conv-of-a-helper", turnId: TURN, itemId: "msg_0", delta: "An earlier answer" } });
  tell({ method: "turn/completed", params: { threadId: "conv-of-a-helper", turn: turnThat(TURN, "completed") } });
};

const open = (id: RequestId, cwd: string) => {
  const opened: Omit<ThreadStartResponse, "sandbox"> = {
    thread: {
      id: threadId,
      sessionId: threadId,
      forkedFromId: null,
      parentThreadId: null,
      preview: "",
      ephemeral: false,
      section: null,
      sectionEnteredAt: null,
      projectId: null,
      historyMode: "legacy",
      modelProvider: "openai",
      model: null,
      reasoningEffort: null,
      createdAt: 1,
      updatedAt: 1,
      recencyAt: null,
      status: { type: "idle" },
      path: null,
      cwd,
      cliVersion: "0.0.0",
      originator: null,
      source: "appServer",
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
    },
    model: "gpt-a",
    modelProvider: "openai",
    serviceTier: null,
    disabledPluginIds: [],
    cwd,
    instructionSources: [],
    approvalPolicy: "never",
    approvalsReviewer: "user",
    reasoningEffort: null,
  };
  write({ id, result: { ...opened, sandbox: plan.sandbox } });
};

const startTurn = (id: RequestId) => {
  const answer = () => write({ id, result: { turn: turnThat(TURN, "inProgress") } satisfies TurnStartResponse });
  if (!plan.hasty) answer();
  tellOfOthers();
  if (plan.litters) startStubbornHelper();
  for (const [index, method] of plan.asks.entries()) write({ id: `ask-${index}`, method, params: { threadId, turnId: TURN } });
  const told = answerOfTool();
  if (written("tool") !== undefined) void told.then(finish);
  else if (plan.asks.length === 0) finish();
  if (plan.hasty) answer();
};

const receive = (line: string) => {
  note("seen", `${line}\n`);
  const { id, method, params } = decodeMessage(line);
  if (method === "initialized") isReady = true;
  if (id === undefined) return;
  if (method === undefined) {
    // An answer to something it asked.
    unanswered -= 1;
    if (unanswered === 0) finish();
    return;
  }
  const refusal = plan.refuses[method];
  if (refusal !== undefined) return refuse(id, refusal);
  if (method === "initialize") return write({ id, result: { userAgent: "fake", codexHome: "/", platformFamily: "unix", platformOs: "macos" } });
  if (!isReady) return refuse(id, "Not initialized");
  if (method === "account/login/start") return write({ id, result: { type: "apiKey" } });
  if (method === "model/list") return write({ id, result: { data: plan.models, nextCursor: null } });
  if (method === "account/rateLimits/read") return write({ id, result: plan.limits });
  if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
    isResumed = method === "thread/resume";
    if (isResumed) threadId = params?.threadId ?? "";
    return open(id, params?.cwd ?? "");
  }
  if (method === "turn/start") return startTurn(id);
  if (method !== "turn/interrupt" || plan.ends === "never") return;
  write({ id, result: {} });
  write({ method: "turn/completed", params: { threadId, turn: turnThat(TURN, "interrupted") } });
};

const input = createInterface({ input: process.stdin });
input.on("line", receive);
input.on("close", () => {
  if (plan.ends !== "never") process.exit(0);
});
