/** Every provider in a row of its own, by its mark, with how it stands. A row is a link to the provider's own address. */
import type { Html } from "effect/ui/html";
import { ProviderTile } from "@wb/components/shared/provider-logo";
import { SettingsGroup } from "@wb/components/shared/settings-section";
import { StandingLine } from "@wb/features/providers/components/standing-line";
import type { Standing } from "@wb/features/providers/standing";
import { Icon } from "@wb/lib/icon";
import { PlusIcon } from "@wb/lib/icons";
import { plainClick, WorkbenchRoute } from "@wb/lib/routes";
import type { ProviderCredentialView } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const ROW =
  "flex w-full items-center gap-3 px-3 text-left transition-colors outline-none first:rounded-t-xl last:rounded-b-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4";

export const ProviderList = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly rows: ReadonlyArray<{ readonly provider: ProviderCredentialView; readonly standing: Standing }>;
    readonly chosenId: string | undefined;
    readonly onChoose: (providerId: string) => Msg;
    readonly onAdd: Msg;
  },
) =>
  h.nav.attr("aria-label", "Providers").children(
    SettingsGroup(h).children(
      ...opts.rows.map(({ provider: { providerId, protocol, displayName }, standing }) => {
        const isChosen = providerId === opts.chosenId;
        return (
          h.a
            .key(providerId)
            .attr("href", WorkbenchRoute.print(WorkbenchRoute.Providers({ search: { provider: providerId } })))
            .attrs(isChosen ? { "aria-current": "true" } : {})
            // One that is not there to be used steps back behind the others.
            .class(cn(ROW, "min-h-18 py-3", isChosen ? "bg-foreground/[0.06]" : "hover:bg-muted/25", standing.state === "off" && "*:opacity-60"))
            .on("click", plainClick(opts.onChoose(providerId)), { preventDefault: true })
            .children(
              ProviderTile(h, { protocol, name: displayName }),
              h.span.class("min-w-0 flex-1 space-y-0.5").children(
                h.span.class("block truncate text-sm font-medium text-foreground").children(displayName),
                StandingLine(h, standing, { class: "text-muted-foreground/80" }),
              ),
            )
        );
      }),
      h.button
        .attr("type", "button")
        .class(cn(ROW, "min-h-12 py-2 text-sm text-muted-foreground hover:bg-muted/25 hover:text-foreground"))
        .on("click", opts.onAdd)
        .children(h.span.class("flex size-8 shrink-0 items-center justify-center").children(Icon(h, PlusIcon, { class: "size-4" })), "Add provider"),
    ),
  );
