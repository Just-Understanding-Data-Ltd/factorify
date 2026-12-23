import { Layer } from "effect";
import { CommandsLayer } from "./commands";
import { ProviderQueriesLayer } from "./provider-queries";
import { ReadQueriesLayer } from "./read-queries";
import { WebhooksBenchmarksLayer } from "./webhooks-benchmarks-queries";

export * from "../lib/tags";
export * from "./read-queries";
export * from "./commands";
export * from "./provider-queries";
export * from "./webhooks-benchmarks-queries";
export * from "./results";

export const WorkbenchServicesLayer = Layer.mergeAll(ReadQueriesLayer, CommandsLayer, ProviderQueriesLayer, WebhooksBenchmarksLayer);
