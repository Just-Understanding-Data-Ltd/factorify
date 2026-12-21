import { afterAll, beforeAll, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { testPostgres } from "../../../scripts/test-postgres";
import { startListener } from "./listener";
let database: Awaited<ReturnType<typeof testPostgres>>;
let pool: Pool;
const owned: Awaited<ReturnType<typeof startListener>>[] = [];
beforeAll(async () => {
  database = await testPostgres();
  pool = new Pool({ connectionString: database.urls.SHARD_0 });
});
afterAll(async () => {
  await Promise.all(owned.map((listener) => listener.close()));
  await pool?.end();
  await database?.dispose();
});
const eventually = async (check: () => boolean) => {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for notification");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
async function insert(connection: Pick<Client, "query">, id: string) {
  await connection.query(
    "INSERT INTO domain_events(id,tenant_id,type,payload,created_at) VALUES ($1,'native-tenant','native.requested',$2,$3)",
    [id, JSON.stringify({ jobId: id }), Date.now()],
  );
}
it("uses commit notifications without waiting for the recovery sweep; rollback emits no dispatch", async () => {
  const seen: string[] = [];
  owned.push(
    await startListener({
      connectionString: database.urls.SHARD_0,
      databaseId: "shard-0",
      recoverySeconds: 3600,
      deliver: async (message) => {
        seen.push(message.eventId);
      },
    }),
  );
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    await insert(connection, "rolled-back");
    await connection.query("ROLLBACK");
    await connection.query("BEGIN");
    await insert(connection, "committed");
    expect(seen).not.toContain("committed");
    await connection.query("COMMIT");
    await eventually(() => seen.includes("committed"));
    expect(seen).not.toContain("rolled-back");
  } finally {
    connection.release();
  }
});
it("recovers lost session wakeups at startup and leases concurrently without duplicate acceptance", async () => {
  await Promise.all(owned.splice(0).map((listener) => listener.close()));
  await insert(pool, "missed-notification");
  const seen: string[] = [];
  const options = {
    connectionString: database.urls.SHARD_0,
    databaseId: "shard-0",
    recoverySeconds: 3600,
    deliver: async (message: import("@tx-agent-kit/runtime").NativeMessage) => {
      seen.push(message.eventId);
    },
  };
  owned.push(
    ...(await Promise.all([startListener(options), startListener(options)])),
  );
  await eventually(() => seen.includes("missed-notification"));
  expect(seen.filter((id) => id === "missed-notification")).toHaveLength(1);
  const receipt = await pool.query(
    "SELECT status FROM event_deliveries WHERE event_id='missed-notification'",
  );
  expect(receipt.rows[0].status).toBe("accepted");
});
const DAY = 24 * 60 * 60 * 1000;
async function insertAt(id: string, createdAt: number, attempts: number) {
  await pool.query(
    "INSERT INTO domain_events(id,tenant_id,type,payload,created_at) VALUES ($1,'native-tenant','native.requested',$2,$3)",
    [id, JSON.stringify({ jobId: id }), createdAt],
  );
  await pool.query(
    "INSERT INTO event_deliveries(id,tenant_id,event_id,consumer,status,attempts,next_attempt_at) VALUES($1,'native-tenant',$2,'temporal','pending',$3,0)",
    [`temporal:${id}`, id, attempts],
  );
}
const receipt = async (id: string) =>
  (
    await pool.query<{
      status: string;
      attempts: number;
      next_attempt_at: number;
    }>(
      "SELECT status,attempts::int AS attempts,next_attempt_at::float8 AS next_attempt_at FROM event_deliveries WHERE event_id=$1",
      [id],
    )
  ).rows[0];
it("keeps retrying a delivery that has failed many times inside the five-day window, with capped jittered backoff", async () => {
  await Promise.all(owned.splice(0).map((listener) => listener.close()));
  // Four days into a Temporal outage, far past the old ten-claim limit.
  await insertAt("four-day-outage", Date.now() - 4 * DAY, 200);
  const before = Date.now();
  let calls = 0;
  owned.push(
    await startListener({
      connectionString: database.urls.SHARD_0,
      databaseId: "shard-0",
      recoverySeconds: 3600,
      deliver: async () => {
        calls++;
        throw new Error("temporal unavailable");
      },
    }),
  );
  const after = Date.now();
  const row = await receipt("four-day-outage");
  expect(calls).toBe(1);
  expect(row).toMatchObject({ status: "pending", attempts: 201 });
  // Attempt 201 is past the cap: 30 minutes less at most 20% jitter.
  expect(row.next_attempt_at).toBeGreaterThanOrEqual(before + 24 * 60 * 1000);
  expect(row.next_attempt_at).toBeLessThanOrEqual(after + 30 * 60 * 1000);
});
it("delivers once Temporal recovers after a four-day outage", async () => {
  await Promise.all(owned.splice(0).map((listener) => listener.close()));
  await pool.query(
    "UPDATE event_deliveries SET next_attempt_at=0 WHERE event_id='four-day-outage'",
  );
  const seen: string[] = [];
  owned.push(
    await startListener({
      connectionString: database.urls.SHARD_0,
      databaseId: "shard-0",
      recoverySeconds: 3600,
      deliver: async (message) => {
        seen.push(message.eventId);
      },
    }),
  );
  expect(seen).toContain("four-day-outage");
  expect(await receipt("four-day-outage")).toMatchObject({
    status: "accepted",
    attempts: 202,
  });
});
it("dead-letters a delivery still failing five days after its event, retaining it for explicit replay", async () => {
  await Promise.all(owned.splice(0).map((listener) => listener.close()));
  // A six-day outage: the event is six days old and still failing.
  await insertAt("six-day-outage", Date.now() - 6 * DAY, 300);
  // Just over five days old with few attempts (for example a dispatcher that was also down).
  await insertAt("just-over-five-days", Date.now() - 5 * DAY - 1000, 0);
  owned.push(
    await startListener({
      connectionString: database.urls.SHARD_0,
      databaseId: "shard-0",
      recoverySeconds: 3600,
      deliver: async () => {
        throw new Error("temporal unavailable");
      },
    }),
  );
  expect(await receipt("six-day-outage")).toMatchObject({
    status: "dead",
    attempts: 301,
  });
  expect(await receipt("just-over-five-days")).toMatchObject({
    status: "dead",
    attempts: 1,
  });
});

it("reconnects and drains notifications missed by a terminated LISTEN session", async () => {
  await Promise.all(owned.splice(0).map((listener) => listener.close()));
  const seen: string[] = [];
  let ready = 0;
  owned.push(
    await startListener({
      connectionString: database.urls.SHARD_0,
      databaseId: "shard-0",
      recoverySeconds: 3600,
      reconnectMs: 100,
      onReady: () => {
        ready++;
      },
      deliver: async (message) => {
        seen.push(message.eventId);
      },
    }),
  );
  const sessions = await pool.query(
    "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND query='LISTEN outbox_new_event'",
  );
  expect(sessions.rows).toHaveLength(1);
  await pool.query("SELECT pg_terminate_backend($1)", [sessions.rows[0].pid]);
  await insert(pool, "reconnect-missed");
  await eventually(() => ready >= 2 && seen.includes("reconnect-missed"));
  expect(seen.filter((id) => id === "reconnect-missed")).toHaveLength(1);
});
