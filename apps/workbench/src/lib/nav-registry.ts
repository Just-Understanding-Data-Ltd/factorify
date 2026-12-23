import type { IconData } from "@wb/lib/icon";
import {
  BadgeCheckIcon,
  BookOpenIcon,
  BotIcon,
  CalendarDaysIcon,
  FileTextIcon,
  GitBranchIcon,
  InboxIcon,
  LayoutGridIcon,
  LockKeyholeIcon,
  PieChartIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TerminalIcon,
} from "@wb/lib/icons";
import { WorkbenchRoute, type WorkbenchRouteValue } from "@wb/routes";

interface NavItemBase {
  readonly id: string;
  readonly label: string;
  readonly icon: IconData;
  readonly href: string;
  readonly isActive: (route: WorkbenchRouteValue) => boolean;
}

/** A workbench page, reached by navigating to its route. */
interface RoutedNavItem extends NavItemBase {
  readonly external?: false;
  readonly route: () => WorkbenchRouteValue;
}

/** A link that leaves the workbench, such as the API docs. */
interface ExternalNavItem extends NavItemBase {
  readonly external: true;
}

export type NavItem = (RoutedNavItem | ExternalNavItem) & { readonly group: "observe" | "evaluate" | "developer" };

export const WORKBENCH_NAV_ITEMS: ReadonlyArray<NavItem> = [
  {
    id: "dashboard",
    label: "Dashboard",
    group: "observe",
    icon: LayoutGridIcon,
    href: "/",
    route: () => WorkbenchRoute.Dashboard(),
    isActive: (r) => r._tag === "Dashboard",
  },
  {
    id: "workflows",
    label: "Workflows",
    group: "observe",
    icon: GitBranchIcon,
    href: "/workflows",
    route: () => WorkbenchRoute.Workflows({ search: {} }),
    isActive: (r) => r._tag === "Workflows" || r._tag === "WorkflowDetail" || r._tag === "LegacyRunDetail",
  },
  {
    id: "schedules",
    label: "Schedules",
    group: "observe",
    icon: CalendarDaysIcon,
    href: "/schedules",
    route: () => WorkbenchRoute.Schedules(),
    isActive: (r) => r._tag === "Schedules",
  },
  {
    id: "queue",
    label: "Queue",
    group: "observe",
    icon: InboxIcon,
    href: "/queue?bucket=human-approval",
    route: () => WorkbenchRoute.Queue({ search: { bucket: "human-approval" } }),
    isActive: (r) => r._tag === "Queue",
  },
  {
    id: "sessions",
    label: "Sessions",
    group: "observe",
    icon: BotIcon,
    href: "/sessions",
    route: () => WorkbenchRoute.Sessions({ search: {} }),
    isActive: (r) => r._tag === "Sessions",
  },
  {
    id: "annotate",
    label: "Review",
    group: "evaluate",
    icon: BadgeCheckIcon,
    href: "/annotate",
    route: () => WorkbenchRoute.Annotate({ search: {} }),
    isActive: (r) => r._tag === "Annotate" || r._tag === "AnnotateRun" || r._tag === "Comparison",
  },
  {
    id: "annotations",
    label: "Annotations",
    group: "evaluate",
    icon: FileTextIcon,
    href: "/annotations",
    route: () => WorkbenchRoute.Annotations({ search: {} }),
    isActive: (r) => r._tag === "Annotations",
  },
  {
    id: "benchmarks",
    label: "Benchmarks",
    group: "evaluate",
    icon: SparklesIcon,
    href: "/benchmarks",
    route: () => WorkbenchRoute.Benchmarks({ search: {} }),
    isActive: (r) => r._tag === "Benchmarks",
  },
  {
    id: "bandits",
    label: "Bandits & GEPA",
    group: "evaluate",
    icon: PieChartIcon,
    href: "/bandits",
    route: () => WorkbenchRoute.Bandits({ search: {} }),
    isActive: (r) => r._tag === "Bandits",
  },
  {
    id: "api-docs",
    label: "Worker API Docs",
    group: "developer",
    icon: BookOpenIcon,
    href: "/v1/docs",
    external: true,
    isActive: () => false,
  },
  {
    id: "openapi",
    label: "OpenAPI 3.1 JSON",
    group: "developer",
    icon: FileTextIcon,
    href: "/v1/openapi.json",
    external: true,
    isActive: () => false,
  },
];

export const WORKBENCH_SETTINGS_ITEMS: ReadonlyArray<RoutedNavItem> = [
  {
    id: "providers",
    label: "Providers & Keys",
    icon: LockKeyholeIcon,
    href: "/settings/providers",
    route: () => WorkbenchRoute.Providers(),
    isActive: (r) => r._tag === "Providers",
  },
  {
    id: "events",
    label: "Events Stream",
    icon: TerminalIcon,
    href: "/events",
    route: () => WorkbenchRoute.Events({ search: {} }),
    isActive: (r) => r._tag === "Events",
  },
  {
    id: "audit",
    label: "Audit Log",
    icon: ShieldAlertIcon,
    href: "/audit",
    route: () => WorkbenchRoute.Audit({ search: {} }),
    isActive: (r) => r._tag === "Audit",
  },
];

export const pageTitleForRoute = (route: WorkbenchRouteValue): string => {
  switch (route._tag) {
    case "Dashboard":
      return "Dashboard";
    case "Workflows":
      return "Workflows";
    case "WorkflowDetail":
    case "LegacyRunDetail":
      return "Workflow Run";
    case "Schedules":
      return "Schedules";
    case "Queue":
      return "Queue";
    case "Annotate":
    case "AnnotateRun":
    case "Comparison":
      return "Review";
    case "Annotations":
      return "Annotations";
    case "Benchmarks":
      return "Benchmarks";
    case "Bandits":
      return "Bandits & GEPA";
    case "Events":
      return "Events";
    case "Sessions":
      return "Sessions";
    case "Providers":
      return "Providers & Keys";
    case "Audit":
      return "Audit Log";
    case "NotFound":
      return "Dashboard";
  }
};
