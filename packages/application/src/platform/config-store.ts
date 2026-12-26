import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect } from "effect";
import {
  defaultFactorifyConfig,
  readFactorifyConfigToml,
  renderDocumentedConfigToml,
  setProviderPacingInConfigToml,
  upsertQueueInConfigToml,
  type FactorifyConfig,
  type FactorifyQueueConfig,
  type ReadConfig,
} from "@factorify/config";
import { type ControlPlaneError, refuse } from "@factorify/runtime";

export interface ConfigStore {
  readonly configPath: string;
  readonly getConfig: () => FactorifyConfig;
  /** The settings in use, with what config.toml says that does nothing. */
  readonly getReading: () => ReadConfig;
  /** Whether config.toml has changed since it was read: what it says now counts after a restart. */
  readonly isOutdated: () => boolean;
  /** Write this queue's block to config.toml. Other edits made to the file since the start still wait for a restart. */
  readonly syncQueueToToml: (queue: FactorifyQueueConfig) => Effect.Effect<void, ControlPlaneError>;
  /** Turn provider pacing on or off in config.toml, and change its reserve when given, for the next run on. Nothing changes when the file cannot be written. */
  readonly setProviderPacing: (enabled: boolean, reserveFloorPct?: number) => Effect.Effect<void, ControlPlaneError>;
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
        setProviderPacing: (enabled: boolean, reserveFloorPct?: number) =>
          change(`Pacing stays ${reading.config.providerPacing.enabled ? "on" : "off"}, because config.toml cannot be written`, (toml) =>
            setProviderPacingInConfigToml(toml, enabled, reserveFloorPct),
          ),
      };
    },
    catch: (err) =>
      refuse("external_error", `Failed to initialize config.toml at "${configPath}": ${String(err)}`),
  });
