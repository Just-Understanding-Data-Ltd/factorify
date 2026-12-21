/**
 * Provider quotas: how much of each subscription provider's weekly allowance is left, and the
 * pacing weight that slows bandit selection of arms on a provider near its reserve floor.
 */
import { Effect } from "effect";
import type { ProviderQuota, ProviderQuotaError } from "@tx-agent-kit/agents";
import { computeProviderPacingWeight, type ProviderQuotaSnapshot } from "@tx-agent-kit/bandit-arms";
import { ControlPlaneError } from "../schemas";
import { useCase } from "../use-case";
import * as contract from "../catalog/quotas";

export const fromQuotaError = ({ code, message }: ProviderQuotaError) => new ControlPlaneError({ code, message });

export const toQuotaSnapshot = (row: ProviderQuota): ProviderQuotaSnapshot => ({
  providerId: row.provider_id,
  weeklyRemainingPct: row.weekly_remaining_pct,
  ...(row.window_remaining_pct !== null ? { windowRemainingPct: row.window_remaining_pct } : {}),
  weeklyResetAt: row.weekly_reset_at,
  reserveFloorPct: row.reserve_floor_pct,
});

export const listProviderQuotas = useCase({
  ...contract.listProviderQuotas,
  deps: ["configStore", "providerQuotas"],
  run: (deps) =>
    Effect.gen(function* () {
      const config = deps.configStore.getConfig().providerPacing;
      const quotas = yield* deps.providerQuotas.list().pipe(Effect.mapError(fromQuotaError));
      const weights = quotas.map((row) => computeProviderPacingWeight(toQuotaSnapshot(row), config));
      return { config, quotas, weights };
    }),
});

export const upsertProviderQuota = useCase({
  ...contract.upsertProviderQuota,
  deps: ["configStore", "providerQuotas"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const quota = yield* deps.providerQuotas.upsert(input).pipe(Effect.mapError(fromQuotaError));
      const weight = computeProviderPacingWeight(toQuotaSnapshot(quota), deps.configStore.getConfig().providerPacing);
      return { ok: true as const, quota, weight };
    }),
});

export const quotaUseCases = [listProviderQuotas, upsertProviderQuota] as const;
