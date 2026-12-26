/** What is left of the limits of each agent, what pacing does about it, and the switch that turns pacing on or off. */
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ProviderLimits } from "@wb/components/shared/provider-limits";
import { ProviderLogo } from "@wb/components/shared/provider-logo";
import { QueryView } from "@wb/components/shared/query-view";
import { SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { Switch } from "@wb/components/ui/switch";
import { PacingQuery, SetPacingCommand } from "@wb/features/bandits/queries";
import { ProvidersListQuery } from "@wb/features/providers/queries";
import { clock } from "@wb/lib/clock";
import { fmtDateTime, fmtDayAndTime } from "@wb/lib/format";
import { refresh } from "@wb/lib/queries";
import { answeredBy } from "@wb/lib/results";
import { navigatePush, WorkbenchRoute } from "@wb/lib/routes";
import type { PacingState } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  Toggled: { checked: Schema.Boolean },
  Switched: { enabled: Schema.Boolean },
  NotSwitched: { why: Schema.String },
  OpenedProviders: {},
  Retried: {},
});

type Paces = PacingState["providers"][number]["paces"];

/** What pacing does to the arms of an agent, or would do while it is off: a line for each kind of model that it treats differently. */
const paceLines = (paces: Paces, isOn: boolean, now: number | null): ReadonlyArray<string> => {
  const chooses = isOn ? "Pacing chooses" : "Pacing would choose";
  const leaves = isOn ? "Pacing leaves" : "Pacing would leave";
  const isOther = ({ models }: Paces[number]) => models === null;
  return [...paces.filter((pace) => !isOther(pace)), ...paces.filter(isOther)].map(({ models, effect, until }) => {
    const arms = models === null ? (paces.length > 1 ? "its other arms" : "its arms") : `arms with ${models}`;
    switch (effect) {
      case "more":
        return `${chooses} ${arms} more often, because there is plenty left.`;
      case "usual":
        return `${chooses} ${arms} as often as usual.`;
      case "less":
        return `${chooses} ${arms} less often, so that what is left lasts.`;
      case "left_out": {
        const when = until === undefined ? "for now" : `until ${now === null ? fmtDateTime(until) : fmtDayAndTime(until, now)}`;
        return `${leaves} ${arms} out ${when}, unless there is no other to choose.`;
      }
    }
  });
};

export const ProviderPacingCard = Html.component({
  name: "ProviderPacingCard",
  props: Schema.Struct({}),
  model: Schema.Struct({
    /** The time that limits are told by. Null until the clock has said it. */
    now: Schema.NullOr(Schema.Number),
    /** Why pacing could not be turned on or off. */
    refusal: Schema.NullOr(Schema.String),
  }),
  message: Message,
  queries: {
    pacing: { query: PacingQuery, args: () => ({}) },
    providers: { query: ProvidersListQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ now: null, refusal: null }),
  subscriptions: () => [
    clock("workbench/PacingClock", "1 minute", (now) => Message.Ticked({ now })),
  ],
  update: {
    // A limit starts again, and a report gets too old, without anybody telling the page.
    Ticked: ($, { now }) => ($.model.now === null ? $.evolve({ now }) : $.evolve({ now }).run(refresh("providers"))),
    Toggled: ($, { checked }) =>
      $.evolve({ refusal: null }).run(
        SetPacingCommand.make({ enabled: checked }).pipe(
          Command.afterRefetch("5 seconds"),
          answeredBy((why) => Message.NotSwitched({ why }))(({ enabled }) => Message.Switched({ enabled })),
        ),
      ),
    Switched: ($, { enabled }) =>
      $.send(ToastProvider, toast.success({ id: "pacing", title: `Pacing is ${enabled ? "on" : "off"}`, description: "It counts from the next run on" })),
    NotSwitched: ($, { why }) => $.evolve({ refusal: why }),
    OpenedProviders: ($) => $.run(navigatePush(WorkbenchRoute.Providers({ search: {} }))),
    Retried: ($) => $.run(refresh("providers")),
  },
  view: (h, { now, refusal }) =>
    QueryView(h, AsyncResult.all({ pacing: h.queries.pacing, providers: h.queries.providers }), {
      errorTitle: "The limits of your agents can't be read",
      onRetry: Message.Retried(),
      render: ({ pacing, providers }) => {
        const limited = providers.filter(({ enabled, remaining }) => enabled && remaining && remaining.limits.length > 0);
        const hasChoice = pacing.providers.some(({ paces }) => paces.length > 0);
        /** What pacing does to the arms of an agent. Nothing is said while it can choose nowhere, which is said once for all. */
        const linesOf = ({ providerId, remaining }: (typeof providers)[number]) => {
          if (!remaining?.isCurrent) return [`Pacing ${pacing.enabled ? "leaves" : "would leave"} its arms alone until a worker tells of it again.`];
          const paces = pacing.providers.find((paced) => paced.providerId === providerId)?.paces;
          if (!hasChoice || paces === undefined) return [];
          return paces.length > 0 ? paceLines(paces, pacing.enabled, now) : ["Pacing changes nothing here: within each factory, either all arms use up these limits or none do."];
        };
        const kept = pacing.reserveFloorPct > 0 ? ` The last ${pacing.reserveFloorPct}% of each is kept back${limited.some(({ reserve }) => reserve?.isOwn) ? ", unless something else is set for it" : ""}.` : "";
        /** What is kept back of an agent's limits, where that was set for it alone. */
        const ownReserve = ({ reserve }: (typeof providers)[number]) =>
          !reserve?.isOwn ? [] : [reserve.floorPct > 0 ? `Its last ${reserve.floorPct}% is kept back.` : "Nothing of it is kept back."];

        return SettingsSection(
          h,
          {
            title: "Limits of your agents",
            text: `What is left of each, as your workers last heard.${limited.length > 0 ? " The line on a bar shows how much would be left now if it were used evenly." : ""}`,
          },
          SettingsRow(
            h,
            {
              title: "Pacing",
              text: `Chooses an arm more often while its agents have plenty left, and less often when they run low, so that their limits last until they start again. The scarcest limit counts.${kept}`,
              control: Switch(h, { label: "Pacing", checked: pacing.enabled, onToggle: Message.Toggled }),
              isSmall: true,
            },
            refusal === null ? null : h.p.attr("role", "alert").class("text-xs leading-relaxed text-rose-400").children(refusal),
            pacing.providers.length > 0 && !hasChoice
              ? h.p
                  .class(cn("text-xs leading-relaxed", pacing.enabled ? "text-amber-300" : "text-muted-foreground"))
                  .children(
                    'There is nothing to choose between yet: within each factory, all arms use up the same limits. Choose "Try other agents" beside an arm above to make one that uses another.',
                  )
              : null,
          ),
          limited.length === 0
            ? SettingsRow(h, {
                title: "No limits are known yet",
                text: "Sign an agent in on the Providers page, or start a worker on a machine where one is signed in. What is left of its limits then shows here by itself. An agent that uses a key has none.",
                control: Button(h, { variant: "outline", size: "sm" }).on("click", Message.OpenedProviders()).children("Open Providers"),
              })
            : limited.map((provider) =>
                SettingsRow(
                  h,
                  {
                    title: [ProviderLogo(h, { protocol: provider.protocol, name: provider.displayName }), provider.displayName],
                    text: [...linesOf(provider), ...ownReserve(provider)].map((line) => h.span.key(line).class("block").children(line)),
                  },
                  ProviderLimits(h, provider, now),
                )
                  .key(provider.providerId)
                  .attr("data-provider", provider.providerId),
              ),
        );
      },
    }),
});
