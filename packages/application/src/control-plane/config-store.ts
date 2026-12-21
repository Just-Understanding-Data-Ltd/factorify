import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect } from "effect";
import {
  defaultFactorifyConfig,
  parseFactorifyConfigToml,
  renderDocumentedConfigToml,
  upsertQueueInConfigToml,
  type FactorifyConfig,
  type FactorifyQueueConfig,
} from "@tx-agent-kit/config";
import { ControlPlaneError } from "./schemas";

export interface ConfigStore {
  readonly configPath: string;
  readonly getConfig: () => FactorifyConfig;
  readonly getTomlText: () => string;
  readonly syncQueueToToml: (queue: FactorifyQueueConfig) => Effect.Effect<FactorifyConfig, ControlPlaneError>;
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
      let currentConfig = parseFactorifyConfigToml(currentToml, defaultFactorifyConfig);

      return {
        configPath,
        getConfig: () => currentConfig,
        getTomlText: () => currentToml,
        syncQueueToToml: (queue: FactorifyQueueConfig) =>
          Effect.try({
            try: () => {
              const latestToml = existsSync(configPath) ? readFileSync(configPath, "utf8") : currentToml;
              const updated = upsertQueueInConfigToml(latestToml, queue);
              writeFileSync(configPath, updated.toml, { encoding: "utf8", mode: 0o600 });
              currentToml = updated.toml;
              currentConfig = updated.config;
              return currentConfig;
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
