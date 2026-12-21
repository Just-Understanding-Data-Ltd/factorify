import type { DatabaseBinding } from "./driver";
import type { TelemetryConfig } from "./telemetry";

interface OutboxMessage {
  eventId: string;
  tenantId: string;
  databaseId: string;
}

export interface DatabaseEnv<Binding = DatabaseBinding> {
  CONTROL_DB: Binding;
  SHARD_0: Binding;
  SHARD_1: Binding;
}

export interface EdgeEnv<Binding = DatabaseBinding>
  extends DatabaseEnv<Binding>, TelemetryConfig {
  JOBS: Queue<OutboxMessage>;
  EVENTS: Workflow<OutboxMessage>;
  MAINTENANCE: Workflow<{ databaseId: string; cursor?: string }>;
  NATIVE_JOBS?: Workflow<OutboxMessage>;
  NATIVE_DISPATCH?: Queue<OutboxMessage>;
  TEMPORAL_ENABLED?: string;
  NATIVE_TRANSPORT?: string;
  NATIVE_DISPATCHER_URL?: string;
  NATIVE_DISPATCH_QUEUE?: string;
  NATIVE_BRIDGE_SECRET?: string;
  MCP?: Fetcher;
  ASSETS: Fetcher;
  BUCKET: R2Bucket;
  KV: KVNamespace;
  WORKTREE_ID?: string;
  LOCAL_STORAGE_URL?: string;
  LOCAL_STORAGE_TOKEN?: string;
  API: Fetcher;
  RATE_LIMITER?: RateLimit;
  LOCAL_EXTERNAL_EFFECTS?: string;
  ENABLED_MODULES?: string;
  SYSTEM_ADMIN_EMAILS?: string;
  STRIPE_TOPUP_PRICE_ID?: string;
  STRIPE_TOPUP_CREDITS?: string;
  AUTH_SECRET: string;
  APP_URL: string;
  DEFAULT_SHARD: string;
  ENVIRONMENT: "local" | "staging" | "prod";
  RELEASE_COMMIT?: string;
  STRIPE_PUBLISHABLE_KEY?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}

export const shardBindings = <Binding = DatabaseBinding>(
  env: DatabaseEnv<Binding>,
): Readonly<Record<string, Binding>> => ({
  "shard-0": env.SHARD_0,
  "shard-1": env.SHARD_1,
});
