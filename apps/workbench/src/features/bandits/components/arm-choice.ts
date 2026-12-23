import { counted } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";

/** What old results lose, of the chosen factory or of all of them. */
export const whatDecays = (factory: string | null): string => `Every active arm of ${factory ?? "every factory"} loses 5% of its judged runs, and at least one, with what they earned.`;

/** How the arm of a new run is chosen, and what a person can do about it. */
export const ArmChoice = <Msg>(
  h: Html.H<Msg>,
  opts: {
    /** What the chosen factory is called, if one is chosen. */
    readonly factory: string | null;
    /** How often the judge agrees with people, over the runs that both marked. Null until it is read. */
    readonly alignment: { readonly agreementRate: number; readonly totalPairs: number } | null;
    readonly busy: boolean;
    readonly onDraw: Msg;
    readonly onDecay: Msg;
  },
) => {
  const { alignment, busy, factory } = opts;
  const { agreementRate = 0, totalPairs = 0 } = alignment ?? {};
  return SettingsSection(
    h,
    {
      title: "How a new run gets its arm",
      text: [
        "The better the runs of an arm score, the more of the new runs it gets, and one with few runs gets its turn as well.",
        totalPairs > 0 && ` Where both the judge and a person marked a run, they agreed ${counted(Math.round(agreementRate * totalPairs), "time")} out of ${totalPairs}.`,
      ],
    },
    SettingsRow(h, {
      title: "Try it once",
      text: factory === null ? "Choose a factory above to draw one of its arms, as a new run does. No run is started." : `Draws an arm of ${factory}, as a new run does. No run is started.`,
      control: Button(h, { variant: "outline", size: "sm", props: { disabled: busy || factory === null } }).on("click", () => opts.onDraw).children("Draw an arm"),
    }),
    SettingsRow(h, {
      title: "Let old results count less",
      text: `${whatDecays(factory)} New results then weigh more.`,
      control: Button(h, { variant: "outline", size: "sm", props: { disabled: busy } }).on("click", () => opts.onDecay).children("Take 5% off"),
    }),
  );
};
