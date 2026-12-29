/** What the form of an outbound webhook holds: what a saved one fills it in with, what has to be put right in it, and what is sent. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { EVERY_WORKSPACE, OUTBOUND_WEBHOOK_EVENTS } from "@factorify/application/control-plane/schemas";
import { WORKSPACE_ID_HAS, WorkspaceIdSchema } from "@factorify/sdk/protocol";
import { Option, Schema, Struct } from "effect";
import type { OutboundWebhookView } from "@wb/lib/types";

export const OutboundDraftSchema = Schema.Struct({
  name: Schema.String,
  /** Where deliveries are sent. */
  url: Schema.String,
  /** The events that it is told of. */
  events: Schema.Array(Schema.String),
  /** The workspace whose runs it is told of. Empty for every run. */
  workspaceId: Schema.String,
  /** Where people reach the workbench. Empty for none. */
  workbenchUrl: Schema.String,
  enabled: Schema.Boolean,
});
export type OutboundDraft = typeof OutboundDraftSchema.Type;

/** A new one is told of everything, of the runs of `workspace` or of every run. */
export const newOutboundDraft = (workspace = ""): OutboundDraft => ({
  name: "",
  url: "",
  events: [...OUTBOUND_WEBHOOK_EVENTS],
  workspaceId: workspace === EVERY_WORKSPACE ? "" : workspace,
  workbenchUrl: "",
  enabled: true,
});

export const outboundDraftOf = ({ name, url, events, workspaceId, workbenchUrl, enabled }: OutboundWebhookView): OutboundDraft => ({
  name,
  url,
  events,
  workspaceId: workspaceId === EVERY_WORKSPACE ? "" : workspaceId,
  workbenchUrl: workbenchUrl ?? "",
  enabled,
});

const NAME_MOST = 120;
const URL_MOST = 2048;

const isWorkspaceId = Schema.is(WorkspaceIdSchema);

/** What is wrong with an address, or undefined. The control plane also refuses one that leads to a private network, which a browser cannot tell. */
const wrongAddress = (address: string): string | undefined => {
  if (address.length > URL_MOST) return `An address has at most ${URL_MOST} characters`;
  if (!URL.canParse(address)) return "Give a whole address, such as https://example.com/hooks/factorify";
  const { protocol, username, password } = new URL(address);
  if (protocol !== "https:" && protocol !== "http:") return "An address begins with https:// or http://";
  return username !== "" || password !== "" ? "Leave the user name and the password out of the address" : undefined;
};

/** Whether what is sent to an address can be read on the way. */
export const isSentInTheClear = (address: string): boolean => URL.canParse(address.trim()) && new URL(address.trim()).protocol === "http:";

type Wrong = { readonly [Field in "name" | "url" | "events" | "workspaceId" | "workbenchUrl"]?: string };

type CreateInput = (typeof cp.outboundWebhooks.createOutboundWebhook.input)["Type"];
type Changes = Omit<(typeof cp.outboundWebhooks.updateOutboundWebhook.input)["Type"], "webhookId">;

const decodeCreate = Schema.decodeUnknownOption(cp.outboundWebhooks.createOutboundWebhook.input);
const decodeChanges = Schema.decodeUnknownOption(cp.outboundWebhooks.updateOutboundWebhook.input.mapFields(Struct.omit(["webhookId"])));

interface OutboundReading {
  readonly wrong: Wrong;
  /** What keeps it from being sent, where no field says so. */
  readonly lacks?: string;
  /** A new one, as it is sent. Absent while it cannot be. */
  readonly create?: CreateInput;
  /** What differs from the saved one: nothing when nothing was changed. Absent for a new one, and while it cannot be sent. */
  readonly changes?: Changes;
}

const sameEvents = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => a.length === b.length && a.every((event) => b.includes(event));

/** What the form says and sends. `saved` is the webhook as it was when the form was opened, or null for a new one. */
export const readOutboundDraft = (draft: OutboundDraft, saved: OutboundWebhookView | null): OutboundReading => {
  const [name, url, workspace, workbench] = [draft.name.trim(), draft.url.trim(), draft.workspaceId.trim(), draft.workbenchUrl.trim()];
  // In the order of the control plane's own list, whichever order they were ticked in.
  const events = OUTBOUND_WEBHOOK_EVENTS.filter((event) => draft.events.includes(event));
  const [wrongUrl, wrongWorkbench] = [url === "" ? undefined : wrongAddress(url), workbench === "" ? undefined : wrongAddress(workbench)];
  const wrong: Wrong = {
    ...(name.length > NAME_MOST ? { name: `A name has at most ${NAME_MOST} characters` } : {}),
    ...(wrongUrl === undefined ? {} : { url: wrongUrl }),
    ...(events.length === 0 ? { events: "Choose at least one" } : {}),
    ...(workspace === "" || workspace === EVERY_WORKSPACE || isWorkspaceId(workspace) ? {} : { workspaceId: `A workspace id has ${WORKSPACE_ID_HAS}` }),
    ...(wrongWorkbench === undefined ? {} : { workbenchUrl: wrongWorkbench }),
  };
  if (Object.keys(wrong).length > 0) return { wrong };
  if (name === "") return { wrong, lacks: "Give it a name" };
  if (url === "") return { wrong, lacks: "Say where it is sent" };
  const workspaceId = workspace === "" ? EVERY_WORKSPACE : workspace;
  if (saved === null) {
    const create = decodeCreate({ name, url, events, workspaceId, enabled: draft.enabled, ...(workbench === "" ? {} : { workbenchUrl: workbench }) });
    return Option.match(create, { onNone: () => ({ wrong, lacks: "This cannot be sent as it is" }), onSome: (input) => ({ wrong, create: input }) });
  }
  const changes = decodeChanges({
    ...(name === saved.name ? {} : { name }),
    ...(url === saved.url ? {} : { url }),
    ...(sameEvents(events, saved.events) ? {} : { events }),
    ...(workspaceId === saved.workspaceId ? {} : { workspaceId }),
    ...(workbench === (saved.workbenchUrl ?? "") ? {} : { workbenchUrl: workbench === "" ? null : workbench }),
    ...(draft.enabled === saved.enabled ? {} : { enabled: draft.enabled }),
  });
  return Option.match(changes, { onNone: () => ({ wrong, lacks: "This cannot be sent as it is" }), onSome: (input) => ({ wrong, changes: input }) });
};
