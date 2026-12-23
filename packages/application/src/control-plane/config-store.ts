import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect } from "effect";
import {
  defaultFactorifyConfig,
  readFactorifyConfigToml,
  renderDocumentedConfigToml,
  upsertQueueInConfigToml,
  type FactorifyConfig,
  type FactorifyQueueConfig,
  type ReadConfig,
} from "@factorify/config";
import { ControlPlaneError } from "./schemas";

export interface ConfigStore {
  readonly configPath: string;
  readonly getConfig: () => FactorifyConfig;
  /** The settings in use, with what config.toml says that does nothing. */
  readonly getReading: () => ReadConfig;
  /** Whether config.toml has changed since it was read: what it says now counts after a restart. */
  readonly isOutdated: () => boolean;
  /** Write this queue's block to config.toml. Other edits made to the file since the start still wait for a restart. */
  readonly syncQueueToToml: (queue: FactorifyQueueConfig) => Effect.Effect<void, ControlPlaneError>;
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
      let reading = readFactorifyConfigToml(currentToml, defaultFactorifyConfig);

      return {
        configPath,
        getConfig: () => reading.config,
        getReading: () => reading,
        isOutdated: () => existsSync(configPath) && readFileSync(configPath, "utf8") !== currentToml,
        syncQueueToToml: (queue: FactorifyQueueConfig) =>
          Effect.try({
            try: () => {
              const latestToml = existsSync(configPath) ? readFileSync(configPath, "utf8") : currentToml;
              writeFileSync(configPath, upsertQueueInConfigToml(latestToml, queue).toml, { encoding: "utf8", mode: 0o600 });
              const updated = upsertQueueInConfigToml(currentToml, queue);
              currentToml = updated.toml;
              reading = updated;
            },
            catch: (err) =>
              new ControlPlaneError({
                code: "external_error",
                message: `Failed to sync queue "${queue.id}" to config.toml: ${String(err)}`,
              }),
          }),
      };
    },
    catch: (err) =>
      new ControlPlaneError({
        code: "external_error",
        message: `Failed to initialize config.toml at "${configPath}": ${String(err)}`,
      }),
  });
