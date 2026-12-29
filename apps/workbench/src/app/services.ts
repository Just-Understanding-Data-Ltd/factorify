import { Layer } from "effect";
import { BanditsQueriesLayer } from "@wb/features/bandits/queries";
import { BenchmarksQueriesLayer } from "@wb/features/benchmarks/queries";
import { DashboardQueriesLayer } from "@wb/features/dashboard/queries";
import { FactoriesQueriesLayer } from "@wb/features/factories/queries";
import { NotificationsQueriesLayer } from "@wb/features/notifications/queries";
import { OpsQueriesLayer } from "@wb/features/ops/queries";
import { OutboundWebhooksQueriesLayer } from "@wb/features/outbound-webhooks/queries";
import { ProvidersQueriesLayer } from "@wb/features/providers/queries";
import { QueuesQueriesLayer } from "@wb/features/queues/queries";
import { ReviewQueriesLayer } from "@wb/features/review/queries";
import { RunsQueriesLayer } from "@wb/features/runs/queries";
import { SchedulesQueriesLayer } from "@wb/features/schedules/queries";
import { WorkspacesQueriesLayer } from "@wb/features/workspaces/queries";
import { SharedQueriesLayer } from "@wb/lib/queries";

/** All that the pages ask of the control plane. */
export const WorkbenchServicesLayer = Layer.mergeAll(
  SharedQueriesLayer,
  BanditsQueriesLayer,
  BenchmarksQueriesLayer,
  DashboardQueriesLayer,
  FactoriesQueriesLayer,
  NotificationsQueriesLayer,
  OpsQueriesLayer,
  OutboundWebhooksQueriesLayer,
  ProvidersQueriesLayer,
  QueuesQueriesLayer,
  ReviewQueriesLayer,
  RunsQueriesLayer,
  SchedulesQueriesLayer,
  WorkspacesQueriesLayer,
);
