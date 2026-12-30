/** Where the work of each factory goes and where it fails in the days that the page shows, and each component of the work. */
import type { Html } from "effect/ui/html";
import { Section, SectionNote } from "@wb/components/shared/section";
import { COMPONENT_COLUMNS, componentsInWords, type Diagnostics, factoriesInWords } from "@wb/features/dashboard/diagnostics";

const CELL = "px-3 py-2 text-left align-top text-xs";

export const DiagnosticsView = <Msg>(h: Html.H<Msg>, diagnostics: Diagnostics) => {
  const factories = factoriesInWords(diagnostics);
  const components = componentsInWords(diagnostics);
  return h.div.class("space-y-6").children(
    Section(
      h,
      { title: "Where the work goes" },
      factories.length === 0
        ? SectionNote(h, "Nothing went through in these days", "A factory is here once a run of it began, ended or waits.")
        : factories.map(({ factoryId, figures, slowest, failure }) =>
            h.div.key(factoryId).class("space-y-2 px-3 py-3 sm:px-4").children(
              h.h3.class("text-sm font-medium text-foreground").children(factoryId),
              h.dl.class("grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3 xl:grid-cols-5").children(
                figures.map(({ label, value }) => h.div.key(label).class("min-w-0").children(h.dt.class("text-xs text-muted-foreground").children(label), h.dd.class("text-sm text-foreground").children(value))),
              ),
              slowest && h.p.class("text-xs text-muted-foreground").children(slowest),
              failure && h.p.class("text-xs text-amber-200").children(failure),
            ),
          ),
    ),
    components.length === 0
      ? null
      : Section(
          h,
          { title: "Components" },
          h.div.class("overflow-x-auto").children(
            h.table.class("w-full").children(
              h.thead.children(h.tr.children(h.th.attr("scope", "col").class(CELL, "text-muted-foreground").children("Component"), COMPONENT_COLUMNS.map((column) => h.th.key(column).attr("scope", "col").class(CELL, "text-muted-foreground").children(column)))),
              h.tbody.children(
                components.map(({ key, name, where, cells }) =>
                  h.tr.key(key).class("border-t border-border/50").children(
                    h.th.attr("scope", "row").class(CELL, "font-medium text-foreground").children(name, h.span.class("block font-normal text-muted-foreground").children(where)),
                    cells.map((cell, index) => h.td.key(COMPONENT_COLUMNS[index] ?? String(index)).class(CELL, "text-foreground").children(cell)),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
};
