import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect } from "effect";
import {
  addProviderToConfigToml,
  defaultFactorifyConfig,
  readFactorifyConfigToml,
  removeProviderFromConfigToml,
  renderDocumentedConfigToml,
  setProviderPacingInConfigToml,
  setProviderReserveInConfigToml,
  setStopAtReserveInConfigToml,
  upsertQueueInConfigToml,
  type FactorifyConfig,
  type FactorifyQueueConfig,
  type ReadConfig,
} from "@factorify/config";
import { type ControlPlaneError, refuse } from "@factorify/runtime";

/** What of a provider's reserve is to change. A reserve of null is the one for all. */
export interface ProviderReserveChange {
  readonly reserveFloorPct?: number | null;
  readonly stopAtReserve?: boolean;
}

export interface ConfigStore {
  readonly configPath: string;
  readonly getConfig: () => FactorifyConfig;
  /** The settings in use, with what config.toml says that does nothing. */
  readonly getReading: () => ReadConfig;
  /** Whether config.toml has changed since it was read: what it says now counts after a restart. */
  readonly isOutdated: () => boolean;
  /** Write this queue's block to config.toml. Other edits made to the file since the start still wait for a restart. */
  readonly syncQueueToToml: (queue: FactorifyQueueConfig) => Effect.Effect<void, ControlPlaneError>;
  /** Give a provider that was registered its block in config.toml, unless it has one. */
  readonly addProviderToToml: (providerId: string) => Effect.Effect<void, ControlPlaneError>;
  /** Take out the block of a provider that was removed. */
  readonly removeProviderFromToml: (providerId: string) => Effect.Effect<void, ControlPlaneError>;
  /** Set the reserve of one provider in config.toml, or with null leave it to the one for all, and whether it is still asked then, for the next step on. */
  readonly setProviderReserve: (providerId: string, reserve: ProviderReserveChange) => Effect.Effect<void, ControlPlaneError>;
  /** Turn provider pacing on or off in config.toml, and change its reserve when given, for the next run on. Nothing changes when the file cannot be written. */
  readonly setProviderPacing: (enabled: boolean, reserveFloorPct?: number) => Effect.Effect<void, ControlPlaneError>;
  /** Change what config.toml says of clean-ups, which counts from the next clean-up on. Nothing changes when the file cannot be written. */
  readonly changeCleanup: (edit: (toml: string) => { readonly toml: string } & ReadConfig) => Effect.Effect<void, ControlPlaneError>;
}

export const createConfigStore = (configPath: string): Effect.Effect<ConfigStore, ControlPlaneError> =>
  Effect.try({
    try: () => {
      mkdirSync(dirname(configPath), { recursive: true });
      let currentToml: string;
      if (existsSync(configPath)) {
        currentToml = readFileSync(configPath, "utf8");
      } else {
        currentToml = renderDocumentedConfigToml(defaultFactorifyConfig);
        writeFileSync(configPath, currentToml, { encoding: "utf8", mode: 0o600 });
      }
      let reading = readFactorifyConfigToml(currentToml);

      const change = (failure: string, edit: (toml: string) => { readonly toml: string } & ReadConfig): Effect.Effect<void, ControlPlaneError> =>
        Effect.try({
          try: () => {
            const latestToml = existsSync(configPath) ? readFileSync(configPath, "utf8") : currentToml;
            writeFileSync(configPath, edit(latestToml).toml, { encoding: "utf8", mode: 0o600 });
            const updated = edit(currentToml);
            currentToml = updated.toml;
            reading = updated;
          },
          catch: (err) => refuse("external_error", `${failure}: ${err instanceof Error ? err.message : String(err)}`),
        });

      return {
        configPath,
        getConfig: () => reading.config,
        getReading: () => reading,
        isOutdated: () => existsSync(configPath) && readFileSync(configPath, "utf8") !== currentToml,
        syncQueueToToml: (queue: FactorifyQueueConfig) =>
          change(`Failed to sync queue "${queue.id}" to config.toml`, (toml) => upsertQueueInConfigToml(toml, queue)),
        addProviderToToml: (providerId: string) =>
          change(`"${providerId}" gets no block in config.toml`, (toml) => addProviderToConfigToml(toml, providerId)),
        removeProviderFromToml: (providerId: string) =>
          change(`The block of "${providerId}" stays in config.toml`, (toml) => removeProviderFromConfigToml(toml, providerId)),
        setProviderReserve: (providerId: string, { reserveFloorPct, stopAtReserve }: ProviderReserveChange) =>
          change(`The reserve of "${providerId}" stays as it was, because config.toml cannot be written`, (toml) => {
            const withFloor = reserveFloorPct === undefined ? toml : setProviderReserveInConfigToml(toml, providerId, reserveFloorPct).toml;
            return stopAtReserve === undefined ? { toml: withFloor, ...readFactorifyConfigToml(withFloor) } : setStopAtReserveInConfigToml(withFloor, providerId, stopAtReserve);
          }),
        setProviderPacing: (enabled: boolean, reserveFloorPct?: number) =>
          change(`Pacing stays ${reading.config.providerPacing.enabled ? "on" : "off"}, because config.toml cannot be written`, (toml) =>
            setProviderPacingInConfigToml(toml, enabled, reserveFloorPct),
          ),
        changeCleanup: (edit) => change("What config.toml says of clean-ups stays as it was, because it cannot be written", edit),
      };
    },
    catch: (err) =>
      refuse("external_error", `Failed to initialize config.toml at "${configPath}": ${String(err)}`),
  });
