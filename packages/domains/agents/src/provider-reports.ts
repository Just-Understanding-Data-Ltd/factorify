/**
 * What workers report of the providers on their machines: the models each offers, and what is left of
 * its subscription's limits. No report changes a provider's settings, so `updated_at` stays: it is the
 * revision by which workers see that those changed.
 */
import { asc, eq } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type ProviderLimit, ProviderLimitSchema, type ProviderModel } from "@factorify/provider-core/model";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { type PublicProviderView, ReportedModelsSchema, type WorkerOAuthReport } from "./provider-schemas";
import { providerCredentials } from "./schema";

type ProviderCredentialRow = typeof providerCredentials.$inferSelect;

const MINUTE_MS = 60_000;
/**
 * Workers report what is left every ten minutes. After six reports that did not come, the worker is off or its
 * agent is signed out, and what it said last may be spent or full again by now.
 */
const CURRENT_FOR_MS = 60 * MINUTE_MS;

const decodeModels = Schema.decodeUnknownOption(Schema.fromJsonString(ReportedModelsSchema));
const decodeLimits = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ProviderLimitSchema)));

/** A limit as it is at a moment after it was reported: one that has started again since then is full. */
export const limitAt = (limit: ProviderLimit, nowMs: number): ProviderLimit => {
  const restart = limit.resetsAt === undefined ? Number.NaN : Date.parse(limit.resetsAt);
  if (!(restart <= nowMs)) return limit;
  const periodMs = limit.periodMinutes * MINUTE_MS;
  const next = restart + (Math.floor((nowMs - restart) / periodMs) + 1) * periodMs;
  return { ...limit, remainingPct: 100, resetsAt: new Date(next).toISOString() };
};

export const offeredBy = (row: ProviderCredentialRow): NonNullable<PublicProviderView["offered"]> | null => {
  const reported = Option.getOrUndefined(decodeModels(row.models_json));
  return reported && row.models_reported_at ? { ...reported, reportedAt: row.models_reported_at, workerId: row.models_worker_id } : null;
};

export const remainingOf = ({ limits_json, limits_reported_at }: ProviderCredentialRow, nowMs: number): NonNullable<PublicProviderView["remaining"]> | null => {
  const limits = Option.getOrUndefined(decodeLimits(limits_json));
  if (limits === undefined || limits_reported_at === null) return null;
  return {
    limits: limits.map((limit) => limitAt(limit, nowMs)),
    reportedAt: limits_reported_at,
    isCurrent: nowMs - Date.parse(limits_reported_at) < CURRENT_FOR_MS,
  };
};

/** What the choice of an arm goes by for one provider. */
export interface CurrentLimits {
  readonly providerId: string;
  readonly defaultModel: string | null;
  /** What it was last said to offer, by which a model may have more names. */
  readonly models: ReadonlyArray<ProviderModel>;
  readonly limits: ReadonlyArray<ProviderLimit>;
}

/** The providers that are on and have limits, of which a worker has told lately. */
export const listCurrentLimits = (db: ControlPlaneSqlite, nowMs: number): ReadonlyArray<CurrentLimits> =>
  db
    .select()
    .from(providerCredentials)
    .where(eq(providerCredentials.enabled, true))
    .orderBy(asc(providerCredentials.provider_id))
    .all()
    .flatMap((row) => {
      const remaining = remainingOf(row, nowMs);
      if (!remaining?.isCurrent || remaining.limits.length === 0) return [];
      return [{ providerId: row.provider_id, defaultModel: row.default_model, models: offeredBy(row)?.models ?? [], limits: remaining.limits }];
    });

export const storeReports = (tx: ControlPlaneSqlite, { workerId, providerModels = [], providerLimits = [] }: WorkerOAuthReport, ts: string): void => {
  const store = (providerId: string, reported: Partial<ProviderCredentialRow>) =>
    tx.update(providerCredentials).set(reported).where(eq(providerCredentials.provider_id, providerId)).run();
  for (const { providerId, models, fallbackOptions } of providerModels) {
    store(providerId, { models_json: JSON.stringify({ models, fallbackOptions }), models_reported_at: ts, models_worker_id: workerId ?? null });
  }
  for (const { providerId, limits } of providerLimits) store(providerId, { limits_json: JSON.stringify(limits), limits_reported_at: ts });
};
