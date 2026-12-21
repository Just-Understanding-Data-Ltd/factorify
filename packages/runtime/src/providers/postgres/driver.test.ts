import { Client, Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { DatabaseBinding, parseNumeric } from "./driver";

// Unconnected pg instances: neither constructor opens a socket, and the
// overridden methods keep every test off the network.
function makeFakeClient(
  query: (sql: string) => Promise<{ rows: never[]; rowCount: number }>,
  release: (destroy?: boolean) => void,
) {
  return Object.assign(new Client(), { query, release });
}

function makeFakePool(client: ReturnType<typeof makeFakeClient>): Pool {
  return Object.assign(new Pool(), { connect: vi.fn(async () => client) });
}

describe("Postgres DatabaseBinding.transaction", () => {
  it("preserves the original error and destroys the pooled connection when ROLLBACK fails", async () => {
    const originalError = new Error("action failure");
    const release = vi.fn();
    const query = vi.fn(async (sql: string) => {
      if (sql === "ROLLBACK") throw new Error("connection broken during rollback");
      return { rows: [], rowCount: 0 };
    });
    const binding = new DatabaseBinding(makeFakePool(makeFakeClient(query, release)));

    await expect(
      binding.transaction(async () => {
        throw originalError;
      }),
    ).rejects.toBe(originalError);

    expect(query).toHaveBeenCalledWith("BEGIN ISOLATION LEVEL SERIALIZABLE");
    expect(query).toHaveBeenCalledWith("ROLLBACK");
    expect(release).toHaveBeenCalledWith(true);
  });

  it("releases the connection cleanly without destroying it when ROLLBACK succeeds", async () => {
    const originalError = new Error("constraint violation");
    const release = vi.fn();
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const binding = new DatabaseBinding(makeFakePool(makeFakeClient(query, release)));

    await expect(
      binding.transaction(async () => {
        throw originalError;
      }),
    ).rejects.toBe(originalError);

    expect(release).toHaveBeenCalledWith(false);
  });

  it("absorbs checked-out client error events, destroys the client, and cleans up listeners", async () => {
    const release = vi.fn();
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const client = makeFakeClient(query, release);
    const binding = new DatabaseBinding(makeFakePool(client));

    const result = await binding.transaction(async () => {
      client.emit("error", new Error("connection terminated unexpectedly"));
      return "ok";
    });

    expect(result).toBe("ok");
    expect(release).toHaveBeenCalledWith(true);
    expect(client.listenerCount("error")).toBe(0);
  });

  it("parses exact safe integer NUMERIC values while preserving decimals as strings", () => {
    expect(parseNumeric("50")).toBe(50);
    expect(parseNumeric("-100")).toBe(-100);
    expect(parseNumeric("12.34")).toBe("12.34");
    expect(parseNumeric("99999999999999999999")).toBe("99999999999999999999");
  });
});
