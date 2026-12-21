import { project } from "../project.config";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { mergeSecretTemplate, type Environment } from "./setup-lib";
const TelemetryModeSchema = Schema.Literals(["console", "local", "gcp", "off"]);
export type TelemetryMode = typeof TelemetryModeSchema.Type;
export const isTelemetryMode = Schema.is(TelemetryModeSchema);
interface TelemetrySetting {
  mode: TelemetryMode;
  endpoint?: string;
}
export interface ObservabilityConfiguration {
  version: 1;
  environments: Partial<Record<Environment, TelemetrySetting>>;
}
const TelemetrySettingSchema = Schema.Struct({
  mode: TelemetryModeSchema,
  endpoint: Schema.optionalKey(Schema.String),
});
const decodeObservability = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      environments: Schema.Struct({
        local: Schema.optionalKey(TelemetrySettingSchema),
        staging: Schema.optionalKey(TelemetrySettingSchema),
        prod: Schema.optionalKey(TelemetrySettingSchema),
      }),
    }),
  ),
);
export const readObservability = async (
  root: string,
): Promise<ObservabilityConfiguration> => {
  const { version, environments } = decodeObservability(
    await readFile(join(root, "observability.config.json"), "utf8"),
  );
  return { version, environments: { ...environments } };
};
export function validateObservability(
  mode: string,
  environment: Environment,
  endpoint?: string,
): string[] {
  if (!["console", "local", "gcp", "off"].includes(mode))
    return ["Choose --observability console|local|gcp|off"];
  if (environment !== "local" && ["console", "local"].includes(mode))
    return ["Deployed environments require gcp or explicit off"];
  if (mode === "gcp") {
    try {
      const url = new URL(endpoint ?? "");
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        return [
          "Provide --otel-endpoint https://telemetry.your-domain.example",
        ];
    } catch {
      return ["Provide --otel-endpoint https://telemetry.your-domain.example"];
    }
  }
  return [];
}
export async function configureObservability(
  root: string,
  environment: Environment,
  mode: TelemetryMode,
  endpoint?: string,
) {
  const errors = validateObservability(mode, environment, endpoint);
  if (errors.length) throw new Error(errors.join("; "));
  const config = await readObservability(root);
  config.environments[environment] = {
    mode,
    ...(mode === "gcp" && endpoint !== undefined ? { endpoint } : {}),
  };
  await writeFile(
    join(root, "observability.config.json"),
    JSON.stringify(config, null, 2) + "\n",
  );
  for (const app of ["api", "worker"]) {
    const path = join(root, `apps/${app}/wrangler.jsonc`),
      value = JSON.parse(await readFile(path, "utf8"));
    const selected =
      environment === "local" ? value : (value.env[environment] ??= {});
    selected.vars ??= {};
    if (mode === "gcp") selected.vars.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
    else delete selected.vars.OTEL_EXPORTER_OTLP_ENDPOINT;
    selected.vars.OTEL_SERVICE_NAME = `${value.name}-${environment}`;
    await writeFile(path, JSON.stringify(value, null, 2) + "\n");
  }
  if (mode === "gcp") {
    const target = environment === "local" ? "dev" : environment;
    for (const file of [`.env.${target}`, `.env.temporal.${target}`]) {
      const path = join(root, file),
        existing = await readFile(path, "utf8").catch(() => "");
      await writeFile(
        path,
        mergeSecretTemplate(
          existing,
          ["OTEL_ACCESS_CLIENT_ID", "OTEL_ACCESS_CLIENT_SECRET"].map(
            (key) => `${key}=op://${project.slug}-services/${target}/${key}`,
          ),
        ),
      );
    }
  }
  const path = join(root, "AGENTS.md");
  let instructions = await readFile(path, "utf8");
  const block = `<!-- observability:decision:start -->\nObservability decisions: ${JSON.stringify(config.environments)}. Ask the user before choosing any unset environment. GCP collector on own hardware is the staging/prod default; off must be explicit.\n<!-- observability:decision:end -->`;
  instructions = instructions.includes("<!-- observability:decision:start -->")
    ? instructions.replace(
        /<!-- observability:decision:start -->[\s\S]*?<!-- observability:decision:end -->/,
        block,
      )
    : instructions + "\n" + block + "\n";
  await writeFile(path, instructions);
  return {
    mode,
    steps:
      mode === "gcp"
        ? [
            "Provision a dedicated collector host, GCP writer identity and Tunnel/Access service-token policy (docs/OBSERVABILITY.md).",
            "Inject collector credentials and tunnel token from 1Password; start deployment/observability/compose.yaml on that host.",
            "Set the Tunnel origin to http://collector:4318 and require Service Auth for the dedicated telemetry hostname.",
            "Upload OTEL_ACCESS_CLIENT_ID and OTEL_ACCESS_CLIENT_SECRET to API/jobs Workers; inject the same references into native hosts.",
            "Run the explicit GCP canary before claiming production ingestion.",
          ]
        : [
            mode === "local"
              ? "Start the isolated local collector stack and set OTEL_EXPORTER_OTLP_ENDPOINT to its published loopback port."
              : "Telemetry export is disabled; local operation logs remain available.",
          ],
  };
}
