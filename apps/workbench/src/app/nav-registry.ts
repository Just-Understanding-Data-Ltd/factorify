import type { IconData } from "@wb/lib/icon";
import {
  BadgeCheckIcon,
  BellIcon,
  BookOpenIcon,
  BotIcon,
  CalendarDaysIcon,
  CircleCheckIcon,
  FileTextIcon,
  GitBranchIcon,
  InboxIcon,
  LayersIcon,
  LayoutGridIcon,
  LockKeyholeIcon,
  PieChartIcon,
  SendIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TerminalIcon,
} from "@wb/lib/icons";
import { WorkbenchRoute, type WorkbenchRouteValue } from "@wb/lib/routes";

/** A page of the workbench. */
interface PageItem {
  readonly label: string;
  readonly icon: IconData;
  readonly route: WorkbenchRouteValue;
  /** The pages below it, which the menu does not name. */
  readonly pages?: ReadonlyArray<WorkbenchRouteValue["_tag"]>;
  /** Left out of the menu for now. Its address still works. */
  readonly hidden?: true;
}

/** A link that leaves the workbench, such as the API docs. */
interface LinkItem {
  readonly label: string;
  readonly icon: IconData;
  readonly href: string;
}

export const WORKBENCH_NAV: ReadonlyArray<{ readonly label: string; readonly items: ReadonlyArray<PageItem | LinkItem> }> = [
  {
    label: "Observe",
    items: [
      { label: "Dashboard", icon: LayoutGridIcon, route: WorkbenchRoute.Dashboard({ search: {} }), pages: ["Factory"] },
      { label: "Notifications", icon: BellIcon, route: WorkbenchRoute.Notifications() },
      { label: "Workflows", icon: GitBranchIcon, route: WorkbenchRoute.Workflows({ search: {} }), pages: ["WorkflowDetail", "LegacyRunDetail"] },
      { label: "Workspaces", icon: LayersIcon, route: WorkbenchRoute.Workspaces() },
      { label: "Schedules", icon: CalendarDaysIcon, route: WorkbenchRoute.Schedules() },
      { label: "Queue", icon: InboxIcon, route: WorkbenchRoute.Queue({ search: { bucket: "human-approval" } }) },
      { label: "Sessions", icon: BotIcon, route: WorkbenchRoute.Sessions({ search: {} }) },
    ],
  },
  {
    label: "Evaluate",
    items: [
      { label: "Review", icon: BadgeCheckIcon, route: WorkbenchRoute.Annotate({ search: {} }), pages: ["AnnotateRun", "Comparison"] },
      { label: "Annotations", icon: FileTextIcon, route: WorkbenchRoute.Annotations({ search: {} }) },
      { label: "Benchmarks", icon: SparklesIcon, route: WorkbenchRoute.Benchmarks({ search: {} }), hidden: true },
      { label: "Bandits", icon: PieChartIcon, route: WorkbenchRoute.Bandits({ search: {} }) },
    ],
  },
  {
    label: "Developer",
    items: [
      { label: "Worker API Docs", icon: BookOpenIcon, href: "/v1/docs" },
      { label: "OpenAPI 3.1 JSON", icon: FileTextIcon, href: "/v1/openapi.json" },
    ],
  },
];

export const WORKBENCH_SETTINGS: ReadonlyArray<PageItem> = [
  { label: "Approvals", icon: CircleCheckIcon, route: WorkbenchRoute.Approvals() },
  { label: "Providers", icon: LockKeyholeIcon, route: WorkbenchRoute.Providers({ search: {} }) },
  { label: "Outbound webhooks", icon: SendIcon, route: WorkbenchRoute.OutboundWebhooks({ search: {} }) },
  { label: "Events", icon: TerminalIcon, route: WorkbenchRoute.Events({ search: {} }) },
  { label: "Audit log", icon: ShieldAlertIcon, route: WorkbenchRoute.Audit({ search: {} }) },
];

/** What the menu shows of a group. */
export const shownItems = (items: ReadonlyArray<PageItem | LinkItem>) => items.filter((item) => !("hidden" in item));

/** Whether an item is the one for the page that is open. */
export const isShown = ({ route, pages }: PageItem, open: WorkbenchRouteValue): boolean => route._tag === open._tag || (pages?.includes(open._tag) ?? false);

const PAGES = [...WORKBENCH_NAV.flatMap(({ items }) => items).filter((item) => "route" in item), ...WORKBENCH_SETTINGS];

/** What the page is called. An unknown address shows the dashboard. */
export const pageTitleForRoute = (route: WorkbenchRouteValue): string =>
  route._tag === "Factory" ? "Factory" : route._tag === "WorkflowDetail" || route._tag === "LegacyRunDetail" ? "Workflow Run" : (PAGES.find((item) => isShown(item, route))?.label ?? "Dashboard");
