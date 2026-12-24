import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { outlastsDoubleClick } from "@wb/lib/double-click";
import { WorkbenchApiError } from "@wb/lib/errors";
import { optStr } from "@wb/lib/field-schemas";
import { asking } from "@wb/lib/queries";
import { NotificationsTag } from "@wb/lib/tags";

/** What people were told of, of one factory or of all: first what waits for a person, and otherwise the newest first. */
export class NotificationsQuery extends Query.Service<NotificationsQuery>()("workbench/Notifications", {
  args: { factoryId: optStr },
  success: cp.studio.listAlerts.output.fields.alerts,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [NotificationsTag],
}) {
  static readonly layer = this.toLayer((about) => api.ask(cp.studio.listAlerts, about).pipe(Effect.map(({ alerts }) => alerts)));
}

export class DismissCommand extends Command.Service<DismissCommand>()("workbench/DismissNotification", asking(cp.studio.acknowledgeAlert, [NotificationsTag])) {
  static readonly layer = this.toLayer((alert) => outlastsDoubleClick(api.ask(cp.studio.acknowledgeAlert, alert)));
}

export class DismissAllCommand extends Command.Service<DismissAllCommand>()("workbench/DismissAllNotifications", asking(cp.studio.acknowledgeAllAlerts, [NotificationsTag])) {
  static readonly layer = this.toLayer(() => api.ask(cp.studio.acknowledgeAllAlerts, {}));
}

export const NotificationsQueriesLayer = Layer.mergeAll(NotificationsQuery.layer, DismissCommand.layer, DismissAllCommand.layer);
