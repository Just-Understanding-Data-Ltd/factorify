/** Stands in for an agent that speaks the Agent Client Protocol over its standard input and output. */
import { createInterface } from "node:readline";
import type * as acp from "@agentclientprotocol/sdk";
import type { Json } from "effect/Schema";
import { decodeMessage, decodePlan, type Setting } from "./acp-plan.ts";
import { answerByMessage } from "./by-message.ts";
import { answerOfTool, fromSession, type Given, given, wantedTool } from "./fake-tools.ts";
import { note, noteStart, startStubbornHelper, written } from "./fake-record.ts";

type Id = string | number;
type Params = NonNullable<ReturnType<typeof decodeMessage>["params"]>;

noteStart();
const plan = decodePlan(written("plan") ?? "");
const GARBAGE = ["", "INFO agent starting", '{"jsonrpc":"2.0","method":', "null", "[1,2]", '{"jsonrpc":"2.0","method":"session/update","params":{"update":7}}', '{"jsonrpc":"2.0","id":999,"result":{}}'];

const print = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const write = ({ jsonrpc, ...message }: acp.AnyMessage) => {
  if (!plan.garbled) return print({ jsonrpc, ...message });
  for (const line of GARBAGE) process.stdout.write(`${line}\n`);
  // Even its messages are not quite JSON-RPC.
  return print("result" in message ? { ...message, error: null } : message);
};
const answer = (id: Id, result: Json) => write({ jsonrpc: "2.0", id, result });
const refuse = (id: Id, error: acp.ErrorResponse) => write({ jsonrpc: "2.0", id, error });

const NEW_SESSION = "conv-new";
const modelIds = Object.keys(plan.models);
const modelSetting = (current: string) =>
  modelIds.length === 0
    ? []
    : ([{ id: "model", name: "Model", category: "model", type: "select", currentValue: current, options: modelIds.map((value) => ({ value, name: value.toUpperCase() })) }] satisfies ReadonlyArray<acp.SessionConfigOption>);
const settingsWith = (model: string) => [...modelSetting(model), ...(plan.models[model] ?? [])];
let settings: ReadonlyArray<Setting> = [...plan.settings, ...settingsWith(modelIds[0] ?? "")];
let sessionId = NEW_SESSION;
let authenticated = !plan.wantsAuthentication;
let promptId: Id = 0;
let prompted = "";
let unanswered = plan.asks.length;
/** The server that the conversation was opened with, if any. */
let lent: Given | undefined;
const TOOL_ASK = "ask-tool";
/** Takes the option that its client chose. */
let answered: (optionId: string | undefined) => void = () => undefined;

const update = (body: object) =>
  write({ jsonrpc: "2.0", method: "session/update" satisfies acp.ClientNotificationMethod, params: { sessionId, update: body } });
const EARLIER = [
  { sessionUpdate: "user_message_chunk", content: { type: "text", text: "An earlier question" } },
  { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "An earlier answer" } },
  { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 1, currency: "USD" } },
] satisfies ReadonlyArray<acp.SessionUpdate>;
const finish = () => {
  for (const body of plan.updates) update(body);
  const { ends } = plan;
  if (ends === "never" || ends === "when cancelled") return;
  if ("stopReason" in ends) answer(promptId, { stopReason: ends.stopReason });
  else if ("error" in ends) refuse(promptId, ends.error);
  else {
    process.stderr.write(ends.stderr);
    process.exit(ends.exitCode);
  }
};

/** Ask for leave to call the tool, as an agent does that knows of it only from its conversation. */
const mayCall = async (): Promise<boolean> => {
  const { toolCall, ...rest } = plan.toolAsk;
  const options = (["allow_once", "allow_always", "reject_once"] as const).map((kind) => ({ optionId: `id-${kind}`, name: kind, kind }));
  const chosen = new Promise<string | undefined>((resolve) => {
    answered = resolve;
  });
  write({ jsonrpc: "2.0", id: TOOL_ASK, method: "session/request_permission" satisfies acp.ClientRequestMethod, params: { sessionId, ...rest, toolCall: { toolCallId: "t1", ...toolCall }, options } });
  return (await chosen) === "id-allow_once";
};
const useTool = async (server: Given) => {
  const call = { toolCallId: "t1", title: "factorify_look_up_price" };
  update({ sessionUpdate: "tool_call", ...call, kind: "other", status: "pending", rawInput: wantedTool()?.input } satisfies acp.SessionUpdate);
  const text = (await answerOfTool(server)) ?? "";
  update({ sessionUpdate: "tool_call_update", ...call, status: "completed", content: [{ type: "content", content: { type: "text", text } }] } satisfies acp.SessionUpdate);
  update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } satisfies acp.SessionUpdate);
  answer(promptId, { stopReason: "end_turn" });
};
/** What it does once its client has answered all it asked. */
const work = () => {
  const wanted = wantedTool();
  const server = lent ?? given();
  if (wanted === undefined) {
    void answerOfTool(server);
    return finish();
  }
  if (server !== undefined) return void useTool(server);
  // It numbers no message, so only a new prompt tells one from the next.
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answerByMessage(prompted, wanted) } } satisfies acp.SessionUpdate);
  return answer(promptId, { stopReason: "end_turn" });
};

const open = (id: Id, continued: string | undefined, { mcpServers = [] }: Params) => {
  if (plan.opening) return refuse(id, plan.opening);
  if (!authenticated) return refuse(id, { code: -32000, message: "Authentication required" });
  sessionId = continued ?? NEW_SESSION;
  lent = fromSession(mcpServers, mayCall);
  if (continued !== undefined) for (const body of EARLIER) update(body);
  return answer(id, { ...(continued === undefined ? { sessionId } : {}), ...(settings.length > 0 ? { configOptions: settings } : {}), ...plan.session });
};
const reopen = (id: Id, params: Params) => open(id, params.sessionId, params);

const change = (id: Id, { configId, value }: Params) => {
  const setting = settings.find((candidate) => candidate.id === configId);
  // Which models there are is for the agent to say, so any is taken here.
  const known = setting?.id === "model" ? value !== "" : setting?.type === "boolean" ? typeof value === "boolean" : setting?.options?.some((option) => option.value === value);
  if (!setting || value === undefined || !known) return refuse(id, { code: -32602, message: `Invalid value ${String(value)} for ${configId}` });
  if (plan.stubborn) return answer(id, { configOptions: settings });
  if (setting.id === "model") settings = [...settings.filter(({ id: kept }) => plan.settings.some((own) => own.id === kept)), ...settingsWith(String(value))];
  else settings = settings.map((other) => (other === setting ? { ...other, currentValue: value } : other));
  return answer(id, plan.terse ? {} : { configOptions: settings });
};

const prompt = (id: Id, { prompt: parts = [] }: Params) => {
  promptId = id;
  prompted = parts.map(({ text }) => text).join("");
  if (plan.ends === "never" || plan.ends === "when cancelled") startStubbornHelper();
  for (const body of plan.firstUpdates) update(body);
  if (plan.asks.length === 0) return work();
  for (const [index, { method, params }] of plan.asks.entries()) write({ jsonrpc: "2.0", id: `ask-${index}`, method, params: { sessionId, ...params } });
};

const answers: Partial<Record<acp.AgentRequestMethod, (id: Id, params: Params) => void>> = {
  initialize: (id) => answer(id, { protocolVersion: plan.protocolVersion, agentCapabilities: plan.capabilities }),
  authenticate: (id) => {
    authenticated = true;
    answer(id, {});
  },
  "session/new": (id, params) => open(id, undefined, params),
  "session/load": reopen,
  "session/resume": reopen,
  "session/set_mode": (id) => answer(id, {}),
  "session/set_config_option": change,
  "session/prompt": prompt,
};

const receive = (line: string) => {
  note("seen", `${line}\n`);
  const { id, method, params = {}, result } = decodeMessage(line);
  if (method === ("session/cancel" satisfies acp.AgentNotificationMethod)) {
    if (plan.ends === "when cancelled") answer(promptId, { stopReason: "cancelled" } satisfies acp.PromptResponse);
    return;
  }
  if (id === undefined) return;
  if (id === TOOL_ASK) return answered(result?.outcome?.optionId);
  if (method === undefined) {
    // An answer to something it asked.
    unanswered -= 1;
    if (unanswered === 0) work();
    return;
  }
  const [, respond] = Object.entries(answers).find(([name]) => name === method) ?? [];
  if (respond === undefined) refuse(id, { code: -32601, message: `Method not found: ${method}` });
  else respond(id, params);
};

const input = createInterface({ input: process.stdin });
input.on("line", receive);
input.on("close", () => {
  note("seen", "input closed\n");
  if (plan.ends !== "never") process.exit(0);
});
