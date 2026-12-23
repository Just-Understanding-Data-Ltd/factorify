/** Telling people of something about a factory: kept in the one list of notifications, announced to open pages and, when it waits for a person, emailed. */
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../platform/use-case";

export interface Notice {
  readonly factoryId: string;
  /** The run that it is about. */
  readonly runId?: string | undefined;
  readonly kind: string;
  readonly title: string;
  readonly detail: string;
  /** Whether it waits for a person to do something. Otherwise they are only told. */
  readonly needsYou: boolean;
  /** Another one with this key is not told again until so many minutes later. */
  readonly once?: { readonly key: string; readonly minutes: number };
}

/** Whether it was told now, rather than a short while ago. */
export const notify = (deps: Pick<ControlPlaneDeps, "alerts" | "bus" | "notifier" | "configStore">, { once, ...notice }: Notice) =>
  Effect.gen(function* () {
    const { fromAddress, toAddress } = deps.configStore.getConfig().alerts;
    const { factoryId, runId, needsYou, title, detail } = notice;
    const { inserted, id } = yield* deps.alerts.raiseDeduped({
      ...notice,
      severity: needsYou ? "warning" : "info",
      fromAddress,
      dedupeKey: once?.key ?? `${notice.kind}:${crypto.randomUUID()}`,
      cooldownMinutes: once?.minutes ?? 0,
    });
    if (!inserted) return false;
    deps.bus.emit("notification.raised", { alertId: id, factoryId, runId: runId ?? null, needsYou });
    if (needsYou) yield* deps.notifier.sendAlert({ title, detail, fromAddress, toAddress });
    return true;
  });
