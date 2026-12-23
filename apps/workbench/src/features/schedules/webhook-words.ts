/** What a webhook is, in words: which calls start a run and what became of those that came, and an example of a call. */
import { counted, matchesWebhookFilters, readJsonPath } from "@factorify/application/control-plane/schemas";
import { Option, Schema } from "effect";
import { fmtAgo, fmtDayAndTime, fmtList } from "@wb/lib/format";
import { fieldLabel, type StartField } from "@wb/lib/start-values";
import type { WebhookCall, WebhookTriggerView } from "@wb/lib/types";
import { sentence } from "@wb/lib/utils";

type Rule = WebhookTriggerView["filterRules"][number];

/** A sentence in which what another app sends is set apart from the rest. */
export type Words = ReadonlyArray<string | { readonly code: string }>;

/** The title of an example. */
const TITLE = "A test";

const listed = new Intl.ListFormat("en-GB");
const eitherOf = new Intl.ListFormat("en-GB", { type: "disjunction" });

const shown = (value: Rule["value"]): Words[number] => ({ code: value === undefined || value === "" ? '""' : String(value) });

/** `a`, `b` or `c`, each of them set apart. */
const inList = (format: Intl.ListFormat, values: ReadonlyArray<string>): Words => {
  let next = 0;
  return format.formatToParts(values).map(({ type, value }) => (type === "element" ? shown(values[next++]) : value));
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
      return values.length === 0 ? [what, " is one of none"] : [what, " is ", ...inList(eitherOf, values)];
    }
  }
};

const rulesInWords = (rules: ReadonlyArray<Rule>): Words => rules.flatMap((rule, index) => [...(index === 0 ? [] : [index === rules.length - 1 ? ", and " : ", "]), ...ruleInWords(rule)]);

/** Which calls start a run. */
export const filterInWords = (rules: ReadonlyArray<Rule>): Words => (rules.length === 0 ? ["Every call starts a run"] : ["Only when ", ...rulesInWords(rules)]);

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
  return last === undefined || lastDeliveryAt === null ? { text: "No call got through yet" } : { text: last, detail: sentence(fmtDayAndTime(lastDeliveryAt, now)) };
};

/** Why every call to it is refused, and what to do about that, or undefined. The control plane names a value as the JSON does, and here it is called as its field is. */
export const obstacleInWords = ({ obstacle, payloadMap }: WebhookTriggerView, fields: ReadonlyArray<StartField>): { readonly text: string; readonly remedy: string } | undefined => {
  if (!obstacle) return undefined;
  const nowhere = payloadMap.length === 0 ? [] : fields.filter(({ key, isRequired }) => isRequired && !payloadMap.some(({ targetField }) => targetField === key));
  if (nowhere.length === 0) return { text: obstacle, remedy: "Choose another factory" };
  return { text: `Its runs need ${fmtList(nowhere.map((field) => `"${fieldLabel(field)}"`))}, and nobody has said where a call has ${nowhere.length === 1 ? "it" : "them"}`, remedy: "Say where" };
};

/** The address of a webhook, for who reaches Factorify where this page came from. */
export const addressAt = (origin: string, { ingestPath }: WebhookTriggerView): string => `${origin}${ingestPath}`;

/** Whether an address only means anything on the computer that Factorify runs on. */
export const isOnlyHere = (origin: string): boolean => /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(origin);

/** Where a webhook looks in a call for something that the workflow of its factory reads. */
interface Place {
  readonly path: string;
  readonly field: StartField;
  /** Whether a call without it is refused, since its run could not do without. */
  readonly isNeeded: boolean;
}

/** Without a map the whole call is what a run is given, so each thing has the name there that the workflow has for it. */
const placesIn = ({ payloadMap }: WebhookTriggerView, fields: ReadonlyArray<StartField>): ReadonlyArray<Place> =>
  fields.flatMap((field) => {
    if (payloadMap.length === 0) return [{ path: field.key, field, isNeeded: field.isRequired }];
    return payloadMap.filter(({ targetField }) => targetField === field.key).map(({ sourcePath, fallback }) => ({ path: sourcePath, field, isNeeded: field.isRequired && fallback === undefined }));
  });

/** What a call has to say, for whoever sets up the app that makes it. `fields` is what the workflow of its factory reads. */
export const whatToSend = (webhook: WebhookTriggerView, fields: ReadonlyArray<StartField>): Words => {
  const places = placesIn(webhook, fields);
  const needed = places.filter(({ isNeeded }) => isNeeded).map(({ path }) => path);
  const others = places.filter(({ isNeeded }) => !isNeeded).map(({ path }) => path);
  return [
    "A JSON object",
    ...(needed.length === 0 ? [] : [" with ", ...inList(listed, needed), `. Without ${needed.length === 1 ? "that" : "them"} it is refused`]),
    places.length === 0 ? ". What is in it becomes the start values of the run." : ".",
    ...(others.length === 0 ? [] : [" It can also have ", ...inList(listed, others), "."]),
    ...(webhook.filterRules.length === 0 ? [] : [" A run starts only when ", ...rulesInWords(webhook.filterRules), "."]),
  ];
};

const has = (body: Schema.JsonObject, path: string): boolean => readJsonPath(body, path) !== undefined;

/** What is wrong with a body to send, or what would become of it. */
export const verdictOn = (text: string, webhook: WebhookTriggerView, fields: ReadonlyArray<StartField>): { readonly tone: "good" | "waits" | "bad"; readonly text: string } => {
  const body = Option.getOrUndefined(decodeBody(text));
  if (body === undefined) return { tone: "bad", text: `This is not a JSON object, such as {"title":"${TITLE}"}` };
  const { matched, because } = matchesWebhookFilters(body, webhook.filterRules);
  if (!matched) return { tone: "waits", text: `Its filter leaves this out: ${because}` };
  const missing = placesIn(webhook, fields).filter(({ path, isNeeded }) => isNeeded && !has(body, path)).map(({ path }) => path);
  if (missing.length > 0) return { tone: "waits", text: `It would be refused: ${fmtList(missing)} ${missing.length === 1 ? "is" : "are"} missing` };
  return { tone: "good", text: "This should get through" };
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

/** A call that the webhook starts a run for: with what the run needs, what the filter asks for and what a map reads, or else with a title for the run. */
export const exampleBody = (webhook: WebhookTriggerView, fields: ReadonlyArray<StartField>): string => {
  const { filterRules, payloadMap } = webhook;
  const needed = placesIn(webhook, fields).filter(({ isNeeded }) => isNeeded);
  const given = needed.reduce<Schema.JsonObject>((body, { path, field }) => put(body, path, field.example ?? TITLE), {});
  const asked = filterRules.reduce((body, rule) => (rule.op === "neq" || matchesWebhookFilters(body, [rule]).matched ? body : put(body, rule.path, passing(rule))), given);
  // Of what the factory does not name, nobody knows whether its runs can do without.
  const unknown = payloadMap.filter(({ targetField, fallback }) => fallback === undefined && !fields.some(({ key }) => key === targetField));
  const read = unknown.reduce((body, { sourcePath }) => (has(body, sourcePath) ? body : put(body, sourcePath, TITLE)), asked);
  return JSON.stringify(payloadMap.length + needed.length > 0 || has(read, "title") || has(read, "topic") ? read : { ...read, title: TITLE });
};

/** A text as a terminal takes it, in which nothing is run. */
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** The same call as a command for a terminal, that signs it. Whoever runs it puts in the secret, which is not known here. */
export const exampleRequest = (address: string, webhook: WebhookTriggerView, fields: ReadonlyArray<StartField>): string =>
  [
    "SECRET='paste the secret here'",
    `BODY=${quoted(exampleBody(webhook, fields))}`,
    "ID=$(openssl rand -hex 8)",
    `SIGNATURE=$(printf '%s.%s' "$ID" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')`,
    `curl ${quoted(address)} \\`,
    "  -H 'content-type: application/json' \\",
    `  -H ${quoted(`${webhook.idempotencyHeader}: `)}"$ID" \\`,
    `  -H ${quoted(`${webhook.signatureHeader}: sha256=`)}"$SIGNATURE" \\`,
    `  --data-raw "$BODY"`,
  ].join("\n");
