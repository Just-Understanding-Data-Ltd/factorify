/** Stands in for an agent that speaks the Agent Client Protocol over its standard input and output. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { readPlan, type RecordFiles, startStubbornHelper } from "./fake-record.ts";

type Json = string | number | boolean | null | ReadonlyArray<Json> | { readonly [key: string]: Json | undefined };
type Params = { readonly [key: string]: Json | undefined };
interface Message {
  readonly id?: string | number;
  readonly method?: string;
}
interface Failure {
  readonly code: number;
  readonly message: string;
  readonly data?: Json;
}

/** A session setting, as the protocol has it. */
export interface Setting {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly type: string;
  readonly currentValue: string | boolean;
  readonly options?: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  readonly [key: string]: Json | undefined;
}

export interface AcpPlan extends RecordFiles {
  readonly protocolVersion: number;
  readonly capabilities: Params;
  /** Settings a session has whatever its model. */
  readonly settings: ReadonlyArray<Setting>;
  /** What session/new, load and resume answer besides the id and the settings. */
  readonly session: Params;
  /** Its models, each with the settings a session has while that one is chosen. The first is the default. */
  readonly models: { readonly [id: string]: ReadonlyArray<Setting> };
  /** Answers a changed setting with nothing, as some agents do. */
  readonly terse: boolean;
  /** Says it changed a setting and keeps the old value. */
  readonly stubborn: boolean;
  /** What it does before it answers a request that opens a conversation. */
  readonly opening?: Failure | undefined;
  /** Opens a conversation only after "authenticate". */
  readonly wantsAuthentication: boolean;
  /** Sent as session/update while it works on the prompt. */
  readonly updates: ReadonlyArray<Params>;
  /** What it asks of its client before it answers. */
  readonly asks: ReadonlyArray<{ readonly method: string; readonly params: Params }>;
  readonly garbled: boolean;
  /** How the prompt ends: a stop reason, an error, a crash or never. */
  readonly ends: { readonly stopReason: string } | { readonly error: Failure } | { readonly exitCode: number; readonly stderr: string } | "never" | "when cancelled";
}

const { plan } = readPlan<AcpPlan>();
const GARBAGE = ["", "INFO agent starting", '{"jsonrpc":"2.0","method":', "null", "[1,2]", '{"jsonrpc":"2.0","method":"session/update","params":{"update":7}}', '{"jsonrpc":"2.0","id":999,"result":{}}'];

const write = (message: Params) => {
  if (plan.garbled) process.stdout.write(GARBAGE.map((line) => `${line}\n`).join(""));
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
};
const NEW_SESSION = "conv-new";
const modelIds = Object.keys(plan.models);
const modelSetting = (current: string): ReadonlyArray<Setting> =>
  modelIds.length === 0
    ? []
    : [{ id: "model", name: "Model", category: "model", type: "select", currentValue: current, options: modelIds.map((value) => ({ value, name: value.toUpperCase() })) }];
const settingsWith = (model: string) => [...modelSetting(model), ...(plan.models[model] ?? [])];
let settings: ReadonlyArray<Setting> = [...plan.settings, ...settingsWith(modelIds[0] ?? "")];
let sessionId = NEW_SESSION;
let authenticated = !plan.wantsAuthentication;
let promptId: string | number = 0;
let unanswered = plan.asks.length;

const update = (body: Params) => write({ method: "session/update", params: { sessionId, update: body } });
const finish = () => {
  for (const body of plan.updates) update(body);
  const { ends } = plan;
  if (ends === "never" || ends === "when cancelled") return;
  if ("stopReason" in ends) write({ id: promptId, result: { stopReason: ends.stopReason } });
  else if ("error" in ends) write({ id: promptId, error: { ...ends.error } });
  else {
    process.stderr.write(ends.stderr);
    process.exit(ends.exitCode);
  }
};

const open = (id: string | number, continued: string | undefined) => {
  if (plan.opening) return write({ id, error: { ...plan.opening } });
  if (!authenticated) return write({ id, error: { code: -32000, message: "Authentication required" } });
  sessionId = continued ?? NEW_SESSION;
  if (continued !== undefined) {
    update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "An earlier question" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "An earlier answer" } });
    update({ sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 1, currency: "USD" } });
  }
  return write({ id, result: { ...(continued === undefined ? { sessionId } : {}), ...plan.session, ...(settings.length > 0 ? { configOptions: settings } : {}) } });
};

const change = (id: string | number, configId: string | undefined, value: string | boolean | undefined) => {
  const setting = settings.find((candidate) => candidate.id === configId);
  // Which models there are is for the agent to say, so any is taken here.
  const known = setting?.id === "model" ? value !== "" : setting?.type === "boolean" ? typeof value === "boolean" : setting?.options?.some((option) => option.value === value);
  if (!setting || value === undefined || !known) return write({ id, error: { code: -32602, message: `Invalid value ${String(value)} for ${configId}` } });
  if (setting.id === "model") settings = [...settings.filter(({ id: kept }) => plan.settings.some((own) => own.id === kept)), ...settingsWith(String(value))];
  else if (!plan.stubborn) settings = settings.map((other) => (other === setting ? { ...other, currentValue: value } : other));
  return write({ id, result: plan.terse ? {} : { configOptions: settings } });
};

const receive = (line: string) => {
  appendFileSync(plan.seen, `${line}\n`);
  const { id, method, params }: Message & { readonly params?: { readonly sessionId?: string; readonly configId?: string; readonly value?: string | boolean } } = JSON.parse(line);
  if (method === "session/cancel") {
    if (plan.ends === "when cancelled") write({ id: promptId, result: { stopReason: "cancelled" } });
    return;
  }
  if (id === undefined) return;
  if (method === undefined) {
    // An answer to something it asked.
    unanswered -= 1;
    if (unanswered === 0) finish();
    return;
  }
  if (method === "initialize") return write({ id, result: { protocolVersion: plan.protocolVersion, agentCapabilities: plan.capabilities } });
  if (method === "authenticate") {
    authenticated = true;
    return write({ id, result: {} });
  }
  if (method === "session/new") return open(id, undefined);
  if (method === "session/load" || method === "session/resume") return open(id, params?.sessionId);
  if (method === "session/set_config_option") return change(id, params?.configId, params?.value);
  if (method !== "session/prompt") return write({ id, result: {} });
  promptId = id;
  if (plan.ends === "never" || plan.ends === "when cancelled") startStubbornHelper(plan);
  if (plan.asks.length === 0) return finish();
  for (const [index, { method: asked, params: about }] of plan.asks.entries()) write({ id: `ask-${index}`, method: asked, params: { sessionId, ...about } });
};

const input = createInterface({ input: process.stdin });
input.on("line", receive);
input.on("close", () => {
  if (plan.ends !== "never") process.exit(0);
});
