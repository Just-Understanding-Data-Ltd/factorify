import { agentSessions, providerCredentials } from "@tx-agent-kit/agents/schema";
import { PROVIDER_CATALOG } from "@tx-agent-kit/provider-registry/catalog";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { runMigrations } from "./migrations";
import { openSqliteDb } from "./sqlite";

const now = "2026-01-01T00:00:00.000Z";

describe("a database from before the Agent Client Protocol providers", () => {
  // Antigravity's rows say "acp" there. Left so, its sessions and settings would belong to no provider.
  it("has its Antigravity rows renamed, once, with all else left as it was", async () => {
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));
    db.orm
      .insert(providerCredentials)
      .values([
        { provider_id: "agy", display_name: "My Antigravity", protocol: "acp", home_path: "/srv/agy", is_builtin: true, updated_at: now },
        { provider_id: "codex", display_name: "Codex", protocol: "codex-app-server", updated_at: now },
      ])
      .run();
    db.orm
      .insert(agentSessions)
      .values({ session_id: "s1", protocol: "acp", provider_id: "agy", native_session_id: "agy-conv-1", status: "active", created_at: now, updated_at: now })
      .run();

    const read = () => ({
      providers: db.orm.select().from(providerCredentials).all(),
      sessions: db.orm.select().from(agentSessions).all(),
    });
    await Effect.runPromise(runMigrations(db));
    const migrated = read();
    expect(migrated.providers.map(({ provider_id, protocol }) => [provider_id, protocol])).toEqual([
      ["agy", "agy-stream-json"],
      ["codex", "codex-app-server"],
    ]);
    expect(migrated.providers[0]).toMatchObject({ display_name: "My Antigravity", home_path: "/srv/agy", updated_at: now });
    expect(migrated.sessions).toMatchObject([{ protocol: "agy-stream-json", native_session_id: "agy-conv-1", updated_at: now }]);
    expect(PROVIDER_CATALOG.find(({ protocol }) => protocol === migrated.sessions[0]?.protocol)?.id).toBe("agy");

    await Effect.runPromise(runMigrations(db));
    expect(read()).toEqual(migrated);
    db.raw.close();
  });
});
