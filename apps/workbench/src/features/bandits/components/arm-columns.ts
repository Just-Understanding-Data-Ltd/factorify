/** The rows of the Bandits page: what each says of its arm. */
import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { factoryName } from "@wb/components/shared/run-columns";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import type { DataTableColumn } from "@wb/components/ui/data-table";
import { armSettings } from "@wb/lib/arm-agents";
import { parseJsonSafe } from "@wb/lib/format";
import { statusWords } from "@wb/lib/run-status";
import type { BanditArmRow, FactoryRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

interface RowsOf<Msg> {
  readonly factories: ReadonlyArray<FactoryRow>;
  /** All arms, among which the one that another was made from is looked for. */
  readonly arms: ReadonlyArray<BanditArmRow>;
  readonly onTryOthers: (arm: BanditArmRow) => Msg;
}

export const configOf = ({ config_json: json }: BanditArmRow): Schema.JsonObject => parseJsonSafe(Schema.JsonObject, json, {});

/** How well it does, from 0 to 1, or null while no run says so: the control plane then takes it for one that does well every other time. */
export const chanceOf = ({ ci95, trials }: BanditArmRow): number | null => (trials === 0 ? null : ci95.mean);

/** The words of a row that a search looks in. */
export const armWords = (arm: BanditArmRow, factories: ReadonlyArray<FactoryRow>): ReadonlyArray<string> => [
  arm.slug,
  arm.factory_id,
  factoryName(factories, arm.factory_id),
  statusWords(arm.status),
  ...armSettings(configOf(arm)).flatMap(({ name, value }) => [name, value]),
];

const percent = (share: number): number => Math.round(share * 100);

/** The rest of a longer setting, such as a whole prompt, is told when it is pointed at. */
const LONG = 100;

export const armColumns = <Msg>(h: Html.H<Msg>, { arms, factories, onTryOthers }: RowsOf<Msg>): ReadonlyArray<DataTableColumn<BanditArmRow, Msg>> => {
  const note = (words: string, tone = "text-muted-foreground", why?: string) => h.div.key(words).class(tone).attr("title", why).children(words);

  return [
    {
      id: "slug",
      header: "Arm",
      sortValue: (arm) => arm.slug,
      render: (arm) => {
        const parent = arms.find(({ id }) => id === arm.parent_arm_id);
        const isBest = arm.isLeader && arm.trials > 0;
        return h.div.class("@min-[44rem]/table:min-w-36").children(
          h.div.class("text-[13px] font-medium text-foreground wrap-anywhere").children(arm.slug),
          isBest && note("Best so far", "text-emerald-300"),
          arm.onFrontier && !isBest && note("Good trade-off of quality, cost and time", undefined, "No other active arm beats it on quality, agreement with people, cost and time at once"),
          arm.recommendedRetire && note("Worth retiring, well behind the best", "text-rose-300", "It has had at least 20 runs, and the best arm does better even at the low end of its likely range"),
          parent && note(`Made from ${parent.slug}`),
        );
      },
    },
    {
      id: "factory",
      header: "Factory",
      sortValue: (arm) => factoryName(factories, arm.factory_id),
      cellClass: "text-muted-foreground",
      render: (arm) => factoryName(factories, arm.factory_id),
    },
    { id: "status", header: "Status", sortValue: (arm) => statusWords(arm.status), render: (arm) => StatusBadge(h, arm.status) },
    {
      id: "settings",
      header: "What it sets",
      long: true,
      render: (arm) => {
        const settings = armSettings(configOf(arm));
        return h.div.class("flex flex-wrap items-start justify-between gap-x-3 gap-y-1").children(
          settings.length === 0
            ? h.div.class("text-muted-foreground").children("The factory's own settings")
            : h.dl.class("flex min-w-36 flex-1 flex-wrap gap-x-3").children(
                settings.map(({ name, value }) => {
                  const isLong = value.length > LONG;
                  return h.div.key(name).class("max-w-full min-w-0 wrap-anywhere").children(
                    h.dt.class("inline text-muted-foreground").children(name, " "),
                    h.dd.class("inline").attr("title", isLong ? value : undefined).children(isLong ? `${value.slice(0, LONG)}...` : value),
                  );
                }),
              ),
          // Only a typed workflow has agents that an arm sets by their names.
          factories.some(({ id, workflow_name: workflow }) => id === arm.factory_id && workflow !== null)
            ? Button(h, { variant: "ghost", size: "xs", class: "-mx-2 -my-0.5 text-muted-foreground" })
                .attr("aria-label", `Try other agents than ${arm.slug}`)
                .on("click", () => onTryOthers(arm))
                .children("Try other agents")
            : null,
        );
      },
    },
    { id: "trials", header: "Runs judged", headerWraps: true, align: "right", sortValue: (arm) => arm.trials, render: (arm) => String(arm.trials) },
    {
      id: "mean",
      header: "Chance of doing well",
      headerWraps: true,
      align: "right",
      sortValue: chanceOf,
      render: (arm) => {
        const chance = chanceOf(arm);
        const { ciHigh, ciLow } = arm.ci95;
        return chance === null
          ? h.span.class("text-muted-foreground").children("Not known yet")
          : h.div.children(
              h.div.class(cn("text-[13px]", arm.isLeader && "font-medium")).children(`${percent(chance)}%`),
              h.div.attr("title", "It is in this range with a certainty of 95%").class("whitespace-nowrap text-muted-foreground").children(`likely ${percent(ciLow)} to ${percent(ciHigh)}%`),
            );
      },
    },
  ];
};
