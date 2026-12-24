import { counted } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Folded } from "@wb/components/shared/folded";
import type { DashboardSnapshotData } from "@wb/lib/types";

/** One closed line, because these are worth knowing and never urgent. Nothing when every setting counts. */
const settingsNotice = <Msg>(h: Html.H<Msg>, warnings: DashboardSnapshotData["configWarnings"]) =>
  warnings.length === 0
    ? null
    : Folded(
        h,
        { words: `${counted(warnings.length, "setting in config.toml does", "settings in config.toml do")} not work as written`, class: "w-full" },
        h.ul.class("space-y-1 pt-2 pl-4.5").children(
          warnings.map(({ line, message, setting }) => h.li.key(`${line} ${setting}`).class("break-words").children(`Line ${line}: ${message}`)),
        ),
      );

/** What is seldom looked for: the version, a backup, and the settings that do not count. */
export const Foot = <Msg>(
  h: Html.H<Msg>,
  { busy, config, configWarnings, onBackUp, version }: Pick<DashboardSnapshotData, "config" | "configWarnings" | "version"> & { readonly busy: boolean; readonly onBackUp: Msg },
) =>
  h.footer.class("flex flex-wrap items-center gap-x-6 gap-y-3 pt-2 text-xs text-muted-foreground").children(
    version && h.span.children(`Version ${version}`),
    config.spend.enforced && config.spend.dailyUtcMaxMillicents !== null ? null : h.span.children("Spending has no daily limit"),
    Button(h, { variant: "outline", size: "xs", props: { disabled: busy } }).on("click", () => onBackUp).children("Back up now"),
    settingsNotice(h, configWarnings),
  );
