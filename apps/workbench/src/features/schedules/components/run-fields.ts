/** The fields for the runs that a schedule or a webhook starts: of which factory, in which queue and with which variant. */
import type { Html } from "effect/ui/html";
import { controlClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { ANY_ARM, DEFAULT_QUEUE } from "@wb/features/schedules/run-target";
import { WorkbenchRoute } from "@wb/lib/routes";
import type { BanditArmRow, FactoryRow } from "@wb/lib/types";

interface Choice {
  readonly value: string;
  readonly label: string;
}

const GONE = "(gone)";

/** The choices, with the chosen one also when there is none of it any more. */
const withChosen = (choices: ReadonlyArray<Choice>, chosen: string): ReadonlyArray<Choice> =>
  choices.some(({ value }) => value === chosen) ? choices : [...choices, { value: chosen, label: `${chosen} ${GONE}` }];

const factoryChoices = (factories: ReadonlyArray<FactoryRow>): ReadonlyArray<Choice> =>
  factories.map(({ id, name }) => ({ value: id, label: factories.some((other) => other.id !== id && other.name === name) ? `${name} (${id})` : name }));

/** The variants of a factory that its runs can stay with. A retired one is only shown to who has it. */
const armChoices = (arms: ReadonlyArray<BanditArmRow>, factoryId: string, chosen: string): ReadonlyArray<Choice> => [
  { value: ANY_ARM, label: "Let Factorify choose" },
  ...arms
    .filter(({ id, factory_id, status }) => factory_id === factoryId && (status !== "retired" || id === chosen))
    .map(({ id, slug, status }) => ({ value: id, label: status === "active" ? slug : `${slug} (${status})` })),
];

/** What the chosen variant is called, or undefined when Factorify chooses. */
export const armName = (arms: ReadonlyArray<BanditArmRow>, { factoryId, armId }: { readonly factoryId: string; readonly armId: string }): string | undefined =>
  armId === ANY_ARM ? undefined : withChosen(armChoices(arms, factoryId, armId), armId).find(({ value }) => value === armId)?.label;

const Choose = <Msg>(h: Html.H<Msg>, opts: { readonly value: string; readonly choices: ReadonlyArray<Choice>; readonly onPick: (value: string) => Msg }) =>
  NativeSelect(h, { class: `w-full ${controlClass}`, value: opts.value, onChange: ({ value }) => opts.onPick(value) }).children(nativeSelectOptions(h, opts.choices));

/** `factories` is null while they load. */
export const FactoryField = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly factories: ReadonlyArray<FactoryRow> | null; readonly factoryId: string; readonly onPick: (factoryId: string) => Msg },
) => {
  const { factories, factoryId, onPick } = opts;
  return LabelledField(h, { label: "Factory" }, Choose(h, { value: factoryId, choices: factories === null || factoryId === "" ? [] : withChosen(factoryChoices(factories), factoryId), onPick }));
};

/** `queues` is null while they load. */
export const QueueField = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly queues: ReadonlyArray<string> | null; readonly queueId: string; readonly onPick: (queueId: string) => Msg },
) => {
  const { queues, queueId, onPick } = opts;
  const choices = [...new Set([DEFAULT_QUEUE, ...(queues ?? [queueId])])].map((id) => ({ value: id, label: id }));
  return LabelledField(h, { label: "Queue", hint: "Where its runs wait for a worker" }, Choose(h, { value: queueId, choices: withChosen(choices, queueId), onPick }));
};

export const VariantField = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly arms: ReadonlyArray<BanditArmRow>; readonly factoryId: string; readonly armId: string; readonly onPick: (armId: string) => Msg },
) => {
  const { arms, factoryId, armId, onPick } = opts;
  const hint = [
    "The settings its runs are made with. ",
    h.a
      .attrs({ href: WorkbenchRoute.print(WorkbenchRoute.Bandits({ search: { factory: factoryId } })), target: "_blank", rel: "noopener" })
      .class("text-foreground underline underline-offset-4 hover:no-underline")
      .children("Compare or make variants"),
  ];
  return LabelledField(h, { label: "Variant", hint }, Choose(h, { value: armId, choices: withChosen(armChoices(arms, factoryId, armId), armId), onPick }));
};
