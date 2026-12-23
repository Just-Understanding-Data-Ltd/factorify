/** What a webhook is, in words: which calls start a run and what became of those that came, and an example of a call. */
import { counted, matchesWebhookFilters, readJsonPath } from "@factorify/application/control-plane/schemas";
import { Option, Schema } from "effect";
import { fmtAgo, fmtDayAndTime } from "@wb/lib/format";
import type { WebhookCall, WebhookTriggerView } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";

type Rule = WebhookTriggerView["filterRules"][number];

/** A sentence in which what another app sends is set apart from the rest. */
export type Words = ReadonlyArray<string | { readonly code: string }>;

/** The title of an example. */
const TITLE = "A test";

const eitherOf = new Intl.ListFormat("en-GB", { type: "disjunction" });

const shown = (value: Rule["value"]): Words[number] => ({ code: value === undefined || value === "" ? '""' : String(value) });

/** `a`, `b` or `c`. */
const oneOf = (values: ReadonlyArray<string>): Words => {
  let next = 0;
  return eitherOf.formatToParts(values).map(({ type, value }) => (type === "element" ? shown(values[next++]) : value));
};

const ruleInWords = ({ path, op, value }: Rule): Words => {
  const what = { code: path };
  switch (op) {
    case "eq":
      return [what, " is ", shown(value)];
    case "neq":
      return [what, " is not ", shown(value)];
    case "contains":
      return [what, " contains ", shown(value)];
    case "exists":
      return [what, " is there"];
    case "in": {
      const values = typeof value === "object" ? value : [];
      return values.length === 0 ? [what, " is one of none"] : [what, " is ", ...oneOf(values)];
    }
  }
};

/** Which calls start a run. */
export const filterInWords = (rules: ReadonlyArray<Rule>): Words =>
  rules.length === 0
    ? ["Every call starts a run"]
    : ["Only when ", ...rules.flatMap((rule, index) => [...(index === 0 ? [] : [index === rules.length - 1 ? ", and " : ", "]), ...ruleInWords(rule)])];

/** What became of the calls that it took. */
export const callsInWords = ({ matchedDeliveries: started, totalDeliveries }: WebhookTriggerView): { readonly started: string; readonly leftOut?: string } => {
  const leftOut = totalDeliveries - started;
  return {
    started: started === 0 ? "No runs started yet" : `${counted(started, "run")} started`,
    ...(leftOut > 0 ? { leftOut: `${counted(leftOut, "call")} left out by its filter` } : {}),
  };
};

/** What became of one call. */
export const callInWords = ({ status, detail, enqueued_run_id: runId, delivery_key: key, signed_sha256: signed }: WebhookCall): { readonly text: string; readonly runId?: string; readonly isTest: boolean } => ({
  ...(status === "enqueued" ? { text: "Started a run", ...(runId === null ? {} : { runId }) } : { text: detail }),
  isTest: signed === null && key.startsWith("test"),
});

export const lastCallInWords = ({ enabled, lastDeliveryAt }: WebhookTriggerView, now: number): { readonly text: string; readonly detail?: string } => {
  const last = lastDeliveryAt === null ? undefined : `Last called ${fmtAgo(lastDeliveryAt, now)}`;
  if (!enabled) return { text: "Off", detail: ["Every call is refused", ...(last === undefined ? [] : [last])].join(". ") };
  return last === undefined || lastDeliveryAt === null ? { text: "Not called yet" } : { text: last, detail: sentence(fmtDayAndTime(lastDeliveryAt, now)) };
};

/** The address of a webhook, for who reaches Factorify where this page came from. */
export const addressAt = (origin: string, { ingestPath }: WebhookTriggerView): string => `${origin}${ingestPath}`;

/** Whether an address only means anything on the computer that Factorify runs on. */
export const isOnlyHere = (origin: string): boolean => /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(origin);

/** What is wrong with a body to send, or what the filter makes of it. */
export const verdictOn = (text: string, rules: ReadonlyArray<Rule>): { readonly tone: "good" | "waits" | "bad"; readonly text: string } => {
  const body = Option.getOrUndefined(decodeBody(text));
  if (body === undefined) return { tone: "bad", text: `This is not a JSON object, such as {"title":"${TITLE}"}` };
  const { matched, because } = matchesWebhookFilters(body, rules);
  if (!matched) return { tone: "waits", text: `Its filter leaves this out: ${because}` };
  return { tone: "good", text: rules.length === 0 ? "Every call starts a run" : "Its filter lets this through" };
};
const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));

const isList = Schema.is(Schema.Array(Schema.Json));

/** With a value at a path, inside new objects where there are none. */
const put = (into: Schema.JsonObject, path: string, value: Schema.Json): Schema.JsonObject => {
  const [key = "", ...rest] = path.split(".");
  return { ...into, [key]: rest.length === 0 ? value : inside(into[key], rest, value) };
};
const inside = (was: Schema.Json | undefined, path: ReadonlyArray<string>, value: Schema.Json): Schema.Json => {
  const [first, ...rest] = path;
  // The first of a list is the only place in one that an example needs.
  if (first === "0") return [rest.length === 0 ? value : inside(isList(was) ? was[0] : undefined, rest, value)];
  return put(typeof was === "object" && was !== null && !isList(was) ? was : {}, path.join("."), value);
};

/** A value that passes the rule. */
const passing = ({ path, op, value }: Rule): Schema.Json => {
  if (op === "exists") return /(^|\.)(title|topic)$/.test(path) ? TITLE : "An example";
  return (typeof value === "object" ? value[0] : value) ?? "";
};

/** A call that the webhook starts a run for: with what its filter asks for and what it reads from a call, and a title for the run. */
export const exampleBody = ({ filterRules, payloadMap }: Pick<WebhookTriggerView, "filterRules" | "payloadMap">): string => {
  const has = (body: Schema.JsonObject, path: string) => readJsonPath(body, path) !== undefined;
  const asked = filterRules.reduce<Schema.JsonObject>(
    (body, rule) => (rule.op === "neq" || matchesWebhookFilters(body, [rule]).matched ? body : put(body, rule.path, passing(rule))),
    {},
  );
  const read = payloadMap.reduce((body, { sourcePath, fallback }) => (fallback !== undefined || has(body, sourcePath) ? body : put(body, sourcePath, TITLE)), asked);
  return JSON.stringify(payloadMap.length > 0 || has(read, "title") || has(read, "topic") ? read : { ...read, title: TITLE });
};

/** A text as a terminal takes it, in which nothing is run. */
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** The same call as a command for a terminal, that signs it. Whoever runs it puts in the secret, which is not known here. */
export const exampleRequest = (address: string, webhook: WebhookTriggerView): string =>
  [
    "SECRET='paste the secret here'",
    `BODY=${quoted(exampleBody(webhook))}`,
    "ID=$(openssl rand -hex 8)",
    `SIGNATURE=$(printf '%s.%s' "$ID" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')`,
    `curl ${quoted(address)} \\`,
    "  -H 'content-type: application/json' \\",
    `  -H ${quoted(`${webhook.idempotencyHeader}: `)}"$ID" \\`,
    `  -H ${quoted(`${webhook.signatureHeader}: sha256=`)}"$SIGNATURE" \\`,
    `  --data-raw "$BODY"`,
  ].join("\n");
