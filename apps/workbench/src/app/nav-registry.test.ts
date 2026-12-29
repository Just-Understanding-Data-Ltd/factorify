import { expect, it } from "vitest";
import { WorkbenchRoute, type WorkbenchRouteValue } from "@wb/lib/routes";
import { isShown, pageTitleForRoute, shownItems, WORKBENCH_NAV, WORKBENCH_SETTINGS } from "./nav-registry";

const items = [...WORKBENCH_NAV.flatMap((group) => group.items), ...WORKBENCH_SETTINGS];

it("leads to each page by its address", () => {
  expect(items.map((item) => [item.label, "href" in item ? item.href : WorkbenchRoute.print(item.route)])).toEqual([
    ["Dashboard", "/"],
    ["Notifications", "/notifications"],
    ["Workflows", "/workflows"],
    ["Workspaces", "/workspaces"],
    ["Schedules", "/schedules"],
    ["Queue", "/queue?bucket=human-approval"],
    ["Sessions", "/sessions"],
    ["Review", "/annotate"],
    ["Annotations", "/annotations"],
    ["Benchmarks", "/benchmarks"],
    ["Bandits", "/bandits"],
    ["Worker API Docs", "/v1/docs"],
    ["OpenAPI 3.1 JSON", "/v1/openapi.json"],
    ["Approvals", "/settings/approvals"],
    ["Providers", "/settings/providers"],
    ["Outbound webhooks", "/settings/outbound-webhooks"],
    ["Events", "/events"],
    ["Audit log", "/audit"],
  ]);
});

it("leaves a hidden page out of the menu, and nothing else", () => {
  const shown = WORKBENCH_NAV.flatMap((group) => shownItems(group.items));
  expect(items.filter((item) => !shown.includes(item) && !WORKBENCH_SETTINGS.some((setting) => setting === item)).map((item) => item.label)).toEqual(["Benchmarks"]);
});

it("marks one item for each page, and names the page after it", () => {
  const at = (route: WorkbenchRouteValue) => [items.filter((item) => "route" in item && isShown(item, route)).map((item) => item.label), pageTitleForRoute(route)];
  for (const item of items) if ("route" in item) expect(at(item.route)).toEqual([[item.label], item.label]);
  const params = { runId: "run-1" };
  expect(at(WorkbenchRoute.Factory({ params: { factoryId: "articles" } }))).toEqual([["Dashboard"], "Factory"]);
  expect(at(WorkbenchRoute.WorkflowDetail({ params, search: {} }))).toEqual([["Workflows"], "Workflow Run"]);
  expect(at(WorkbenchRoute.LegacyRunDetail({ params }))).toEqual([["Workflows"], "Workflow Run"]);
  expect(at(WorkbenchRoute.AnnotateRun({ params, search: {} }))).toEqual([["Review"], "Review"]);
  expect(at(WorkbenchRoute.Comparison({ params: { comparisonId: "cmp-1" } }))).toEqual([["Review"], "Review"]);
  expect(at(WorkbenchRoute.NotFound({ params: { "*": "nowhere" } }))).toEqual([[], "Dashboard"]);
});
