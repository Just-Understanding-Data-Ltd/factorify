/** Adding a provider: another account of an agent, or a service. First which agent, then what it is called. */
import { infoForProtocol, PROVIDER_CATALOG, settingsForProtocol } from "@factorify/provider-registry/catalog";
import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { makeRadioGroup } from "effect/ui/kit";
import { ProviderLogo } from "@wb/components/shared/provider-logo";
import { Button } from "@wb/components/ui/button";
import { Dialog } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { fieldHintClass, LabelledField } from "@wb/components/ui/labelled-field";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { CreateProviderCommand } from "@wb/features/providers/queries";
import { answeredBy } from "@wb/lib/results";

const AgentSchema = Schema.Literals(PROVIDER_CATALOG.map(({ id }) => id));
export type Agent = typeof AgentSchema.Type;

export const Agents = makeRadioGroup({ value: AgentSchema });

const Message = UiSchema.TaggedEnum({
  Picked: { agent: AgentSchema },
  Named: { name: Schema.String },
  FolderTyped: { folder: Schema.String },
  Confirmed: {},
  Closed: {},
  Created: { providerId: Schema.String, displayName: Schema.String },
  Refused: { why: Schema.String },
});
type Message = typeof Message.Type;

export const AddProviderEvents = UiSchema.TaggedEnum({ Closed: {}, Added: { providerId: Schema.String } });

const slugOf = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");

/** What is known of an agent, and what a new provider of it is made with. */
const planFor = (agent: Agent, name: string) => {
  const [info] = PROVIDER_CATALOG.filter(({ id }) => id === agent);
  const protocol = info?.protocol ?? agent;
  const { takesSignIn, settingsFolder } = settingsForProtocol(protocol);
  const slug = slugOf(name);
  // A service is known by its own name, and not by the kind that it is.
  const providerId = !takesSignIn || slug === "" || slug.startsWith(`${agent}-`) || slug === agent ? slug : `${agent}-${slug}`;
  const isSignedInHere = takesSignIn && infoForProtocol(protocol)?.signInElsewhere === undefined;
  return {
    protocol,
    displayName: info?.displayName ?? agent,
    providerId,
    takesSignIn,
    /** What keeps its account apart from that of the first one, or `undefined` where nothing here can. */
    folder: isSignedInHere && settingsFolder !== undefined ? `${settingsFolder}${slug === "" ? "" : providerId.slice(agent.length)}` : undefined,
    sharesAccount: takesSignIn && settingsFolder === undefined,
  };
};

export const AddProvider = Html.component({
  name: "AddProvider",
  props: Schema.Struct({ takenIds: Schema.Array(Schema.String) }),
  model: Schema.Struct({
    agent: Schema.NullOr(AgentSchema),
    name: Schema.String,
    /** Null until a person types one: it follows the name. */
    folder: Schema.NullOr(Schema.String),
    isBusy: Schema.Boolean,
    refusal: Schema.NullOr(Schema.String),
  }),
  message: Message,
  events: AddProviderEvents,
  restore: false,
}).make({
  init: () => ({ agent: null, name: "", folder: null, isBusy: false, refusal: null }),
  update: {
    Picked: ($, { agent }) => $.evolve({ agent, folder: null, refusal: null }),
    Named: ($, { name }) => $.evolve({ name, refusal: null }),
    FolderTyped: ($, { folder }) => $.evolve({ folder }),
    Confirmed: ($) => {
      const { agent, name, isBusy } = $.model;
      if (agent === null || isBusy) return $.model;
      const { protocol, providerId, takesSignIn, folder } = planFor(agent, name);
      if (providerId === "" || $.props.takenIds.includes(providerId)) return $.model;
      const homePath = folder === undefined ? "" : ($.model.folder ?? folder).trim();
      return $.evolve({ isBusy: true, refusal: null }).run(
        CreateProviderCommand.make({ providerId, displayName: name.trim(), protocol, ...(takesSignIn ? {} : { authMode: "api_key" as const }), ...(homePath === "" ? {} : { homePath }) }).pipe(
          // The page shows it at once, so it has to be in the list by then.
          Command.afterRefetch("5 seconds"),
          answeredBy((why) => Message.Refused({ why }))(({ provider }) => Message.Created({ providerId: provider.providerId, displayName: provider.displayName })),
        ),
      );
    },
    Created: ($, { providerId, displayName }) =>
      $.send(ToastProvider, toast.success({ id: `provider-${providerId}`, title: `${displayName} was added` })).evolve({ isBusy: false }).emit(AddProviderEvents.Added({ providerId })),
    Refused: ($, { why }) => $.evolve({ isBusy: false, refusal: why }),
    Closed: ($) => $.emit(AddProviderEvents.Closed()),
  },
  view: (h, model) => {
    const plan = model.agent === null ? undefined : planFor(model.agent, model.name);
    const isTaken = plan !== undefined && h.props.takenIds.includes(plan.providerId);
    const canAdd = plan !== undefined && plan.providerId !== "" && !isTaken && !model.isBusy;
    return Dialog(
      h,
      {
        title: "Add a provider",
        text: "Another account of an agent, or a service of your own.",
        onClose: Message.Closed(),
        onSubmit: Message.Confirmed(),
        footer: [
          Button(h, { variant: "outline", class: "max-sm:h-9" }).on("click", Message.Closed()).children("Cancel"),
          Button(h, { class: "max-sm:h-9", props: { type: "submit", disabled: !canAdd } }).children("Add"),
        ],
      },
      h.div.class("space-y-5").children(
        Agents(h, {
          props: { value: model.agent, items: PROVIDER_CATALOG.map(({ id }) => ({ value: id })) },
          onEmit: { Picked: ({ value }) => Message.Picked({ agent: value }) },
          view: (group) =>
            group.root(h.div.attr("aria-label", "Agent").class("grid grid-cols-2 gap-2 sm:grid-cols-3")).children(
              PROVIDER_CATALOG.map(({ id, protocol, displayName }) =>
                group
                  .radio({
                    element: h.button.class(
                      "flex min-h-12 items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm ring-1 ring-border/70 transition-colors outline-none ring-inset hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring data-checked:bg-foreground/[0.08] data-checked:ring-foreground/50",
                    ),
                    value: id,
                  })
                  .children(ProviderLogo(h, { protocol, name: displayName }, { class: "size-5" }), h.span.class("min-w-0 leading-tight [overflow-wrap:anywhere]").children(displayName)),
              ),
            ),
        }),
        plan === undefined
          ? null
          : LabelledField(
              h,
              {
                label: "Name",
                ...(isTaken
                  ? { wrong: `${plan.providerId} is taken. Choose another name.` }
                  : { hint: plan.providerId === "" ? "Factories name it by an id that is made from this." : ["Factories name it by ", h.span.class("font-mono text-foreground").children(plan.providerId), "."] }),
              },
              Input(h, { props: { value: model.name }, onUpdate: ({ value }) => Message.Named({ name: value }) }).attrs({ placeholder: plan.takesSignIn ? "Work" : "OpenRouter", autocomplete: "off" }),
            ),
        plan?.folder === undefined
          ? null
          : LabelledField(
              h,
              { label: "Settings folder", hint: "On the worker's machine. A folder of its own keeps this account apart from the first one." },
              Input(h, { class: "font-mono", props: { value: model.folder ?? plan.folder }, onUpdate: ({ value }) => Message.FolderTyped({ folder: value }) }).attrs({ autocomplete: "off", spellcheck: "false" }),
            ),
        plan?.sharesAccount ? h.p.class(fieldHintClass).children(`${plan.displayName} has one account for each machine, so this one shares the account of the first.`) : null,
        model.refusal === null ? null : h.p.attr("role", "alert").class("text-xs leading-relaxed text-red-300").children(model.refusal),
      ),
    );
  },
});
