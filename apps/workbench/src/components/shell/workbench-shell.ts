import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Icon } from "@wb/lib/icon";
import { ExternalLinkIcon, MenuIcon, SettingsIcon, XIcon } from "@wb/lib/icons";
import { pageTitleForRoute, WORKBENCH_NAV_ITEMS, WORKBENCH_SETTINGS_ITEMS, type NavItem } from "@wb/lib/nav-registry";
import { cn } from "@wb/lib/utils";
import { WorkbenchRoute, type WorkbenchRouteValue } from "@wb/routes";

const renderNavList = <Msg>(
  h: Html.H<Msg>,
  route: WorkbenchRouteValue,
  pendingApprovals: number,
  onNavigate: (target: WorkbenchRouteValue) => Msg,
) => {
  const groups: ReadonlyArray<{ readonly key: NavItem["group"]; readonly label: string }> = [
    { key: "observe", label: "Observe" },
    { key: "evaluate", label: "Evaluate" },
    { key: "developer", label: "Developer" },
  ];

  return h.nav.class("flex-1 overflow-y-auto px-3 py-3 space-y-5").children(
    groups.map((grp) => {
      const items = WORKBENCH_NAV_ITEMS.filter((i) => i.group === grp.key);
      return h.div.key(grp.key).class("space-y-1").children(
        h.div.class("px-2.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80").children(
          grp.label,
        ),
        items.map((item) => {
          const active = item.isActive(route);
          if (item.external) {
            return h.a
              .key(item.id)
              .attrs({ href: item.href, target: "_blank", rel: "noopener noreferrer" })
              .class(
                "flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-sm text-muted-foreground hover:bg-muted/60 hover:text-foreground transition-colors",
              )
              .children(
                h.span.class("flex items-center gap-2.5 min-w-0").children(
                  Icon(h, item.icon, { class: "size-4 shrink-0 opacity-75" }),
                  h.span.class("truncate").children(item.label),
                ),
                Icon(h, ExternalLinkIcon, { class: "size-3 shrink-0 opacity-50" }),
              );
          }
          return h.a
            .key(item.id)
            .attr("href", item.href)
            .class(
              cn(
                "flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-sm transition-colors",
                active
                  ? "bg-accent text-accent-foreground font-medium ring-1 ring-border"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              ),
            )
            .on(
              "click",
              () => onNavigate(item.route()),
              { preventDefault: true },
            )
            .children(
              h.span.class("flex items-center gap-2.5 min-w-0").children(
                Icon(h, item.icon, { class: "size-4 shrink-0" }),
                h.span.class("truncate").children(item.label),
              ),
              item.id === "queue" && pendingApprovals > 0
                ? Badge(h, {
                    variant: "secondary",
                    class: "bg-amber-500/20 text-amber-300 border-amber-500/30 font-mono text-[10px] px-1.5",
                  }).children(String(pendingApprovals))
                : null,
            );
        }),
      );
    }),
  );
};

export const WorkbenchShell = <Msg, R>(
  h: Html.H<Msg>,
  opts: {
    readonly route: WorkbenchRouteValue;
    readonly sseConnected: boolean;
    readonly pendingApprovals: number;
    readonly mobileDrawerOpen: boolean;
    readonly settingsMenuOpen: boolean;
    readonly onToggleMobileDrawer: Msg;
    readonly onCloseMobileDrawer: Msg;
    readonly onToggleSettingsMenu: Msg;
    readonly onNavigate: (target: WorkbenchRouteValue) => Msg;
    readonly content: View.Content<Msg, R>;
  },
) =>
  h.div.class("min-h-screen bg-[#09090b] text-foreground flex flex-col lg:flex-row overflow-x-clip").children(
    // Desktop Sidebar (lg and up)
    h.aside
      .class("hidden lg:flex lg:flex-col lg:w-60 lg:shrink-0 lg:sticky lg:top-0 lg:h-screen border-r border-border/70 bg-zinc-950/90")
      .children(
        h.div.class("h-14 px-4 flex items-center justify-between border-b border-border/60").children(
          h.a
            .attr("href", "/")
            .class("flex items-center gap-2 font-semibold tracking-tight text-sm text-foreground")
            .on("click", () => opts.onNavigate(WorkbenchRoute.Dashboard()), { preventDefault: true })
            .children(
              h.span.class("size-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]"),
              h.span.children("Factorify"),
            ),

        ),
        renderNavList(h, opts.route, opts.pendingApprovals, opts.onNavigate),
        h.div.class("relative px-3 py-2.5 border-t border-border/60").children(
          opts.settingsMenuOpen
            ? h.div
                .attrs({ "data-settings-popover": "true" })
                .class("absolute bottom-full left-3 right-3 mb-2 rounded-lg border border-border bg-zinc-950 p-1.5 shadow-2xl space-y-0.5 z-40")
                .children(
                  h.div.class("px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground").children(
                    "System Logs & Settings",
                  ),
                  WORKBENCH_SETTINGS_ITEMS.map((item) => {
                    const active = item.isActive(opts.route);
                    return h.a
                      .key(item.id)
                      .attr("href", item.href)
                      .class(
                        cn(
                          "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition-colors",
                          active
                            ? "bg-accent text-accent-foreground font-medium"
                            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        ),
                      )
                      .on("click", () => opts.onNavigate(item.route()), { preventDefault: true })
                      .children(
                        Icon(h, item.icon, { class: "size-3.5 shrink-0" }),
                        h.span.children(item.label),
                      );
                  }),
                )
            : null,
          h.div.class("flex items-center justify-between gap-2").children(
            h.button
              .attr("type", "button")
              .attr("aria-label", "Open settings and system logs")
              .class(
                cn(
                  "inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors",
                  opts.settingsMenuOpen || WORKBENCH_SETTINGS_ITEMS.some((i) => i.isActive(opts.route))
                    ? "bg-accent text-accent-foreground font-medium"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                ),
              )
              .on("click", () => opts.onToggleSettingsMenu)
              .children(
                Icon(h, SettingsIcon, { class: "size-4 shrink-0" }),
                h.span.children("Settings"),
              ),

          ),
        ),
      ),

    // Mobile Top Header (Hamburger + Brand + Page Title, NO bottom tab bar)
    h.header
      .class("lg:hidden sticky top-0 z-40 h-13 px-3 flex items-center justify-between border-b border-border/70 bg-zinc-950/95 backdrop-blur-md")
      .children(
        h.div.class("flex items-center gap-2.5 min-w-0").children(
          Button(h, {
            variant: "ghost",
            size: "icon-sm",
            class: "size-9 shrink-0",
          })
            .attrs({ "aria-label": "Open navigation menu", "data-mobile-menu-trigger": "true" })
            .on("click", () => opts.onToggleMobileDrawer)
            .children(Icon(h, MenuIcon, { class: "size-5" })),
          h.span.class("font-semibold text-sm tracking-tight truncate").children("Factorify"),
          h.span.class("text-muted-foreground text-xs").children("/"),
          h.span.class("text-xs text-muted-foreground truncate").children(pageTitleForRoute(opts.route)),
        ),

      ),

    // Mobile Left Slide-Out Drawer (only visible when toggled)
    opts.mobileDrawerOpen
      ? h.div.class("lg:hidden fixed inset-0 z-50 flex").attrs({ "data-mobile-drawer": "true" }).children(
          h.div
            .class("fixed inset-0 bg-black/70 backdrop-blur-xs")
            .on("click", () => opts.onCloseMobileDrawer),
          h.div.class("relative z-10 w-72 max-w-[85vw] h-full bg-zinc-950 border-r border-border flex flex-col shadow-2xl").children(
            h.div.class("h-13 px-4 flex items-center justify-between border-b border-border/60").children(
              h.span.class("font-semibold text-sm flex items-center gap-2").children(
                h.span.class("size-2 rounded-full bg-emerald-400"),
                "Factorify Navigation",
              ),
              Button(h, { variant: "ghost", size: "icon-sm" })
                .attr("aria-label", "Close navigation menu")
                .on("click", () => opts.onCloseMobileDrawer)
                .children(Icon(h, XIcon, { class: "size-4" })),
            ),
            renderNavList(h, opts.route, opts.pendingApprovals, opts.onNavigate),
            h.div.class("px-3 py-2.5 border-t border-border/60 space-y-1").children(
              h.div.class("px-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5").children(
                Icon(h, SettingsIcon, { class: "size-3" }),
                "Settings & Logs",
              ),
              WORKBENCH_SETTINGS_ITEMS.map((item) =>
                h.a
                  .key(item.id)
                  .attr("href", item.href)
                  .class(
                    cn(
                      "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs transition-colors",
                      item.isActive(opts.route)
                        ? "bg-accent text-accent-foreground font-medium"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    ),
                  )
                  .on("click", () => opts.onNavigate(item.route()), { preventDefault: true })
                  .children(Icon(h, item.icon, { class: "size-3.5 shrink-0" }), h.span.children(item.label)),
              ),
            ),
          ),
        )
      : null,

    // Main Content Area
    h.main.class("flex-1 min-w-0 w-full max-w-[1440px] mx-auto px-3 sm:px-6 py-4 sm:py-6").children(
      opts.content,
    ),
  );
