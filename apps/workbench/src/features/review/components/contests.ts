/** How often the results of one arm, or of one version, were preferred over another's. */
import type { Contest } from "@factorify/sdk/protocol";
import type { Html } from "effect/ui/html";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";

/** A count this uneven is taken for a real difference when chance gives one less often than this. */
const RARE = 0.05;
const byChance = (chance: number): string => (chance > RARE ? "Too close to tell" : chance < 0.01 ? "Under 1% of the time" : `${Math.round(chance * 100)}% of the time`);

export const Contests = <Msg>(h: Html.H<Msg>, contests: ReadonlyArray<Contest>) =>
  contests.length > 0 &&
  h.details.attr("open", "").class("rounded-xl border border-border bg-card p-3 text-xs").children(
    h.summary.class("cursor-pointer text-sm font-medium").children("Which was better"),
    Table(h).children(
      TableHeader(h).children(TableRow(h).children(["Factory", "Preferred", "Times", "Over", "Times", "No difference", "By chance alone"].map((name, index) => TableHead(h).key(`${index}`).children(name)))),
      TableBody(h).children(
        contests.map(({ factoryId, by, one, other, oneBetter, otherBetter, same, chance }) => {
          const named = (name: string) => (by === "version" ? `version ${name}` : name);
          return TableRow(h).key(`${factoryId} ${by} ${one} ${other}`).children(
            [factoryId, named(one), `${oneBetter}`, named(other), `${otherBetter}`, `${same}`, byChance(chance)].map((words, index) => TableCell(h).key(`${index}`).children(words)),
          );
        }),
      ),
    ),
  );
