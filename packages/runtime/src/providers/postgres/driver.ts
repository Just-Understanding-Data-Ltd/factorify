import { localStorageBindings } from "../../local-storage";
import { Socket } from "node:net";
import { Pool, types, type PoolClient, type QueryResultRow } from "pg";
import type { SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { DatabaseEnv, EdgeEnv } from "../../env";
import { parameterSql } from "../../sql";

// Millisecond timestamps and credit amounts use bigint. Contracts restrict them to JS safe integers.
const parseInteger = (value: string) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number))
    throw new Error(
      "Postgres integer exceeds the JavaScript safe integer range",
    );
  return number;
};

// Postgres SUM(bigint) returns NUMERIC (OID 1700) with integer digits; parse exact safe integers
// while preserving decimal NUMERIC values as strings without throwing.
export const parseNumeric = (value: string) => {
  if (/^-?\d+$/.test(value)) {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  return value;
};

const queryTypes = {
  getTypeParser: (oid: number, format?: "text" | "binary") =>
    format !== "binary"
      ? oid === 20
        ? parseInteger
        : oid === 1700
          ? parseNumeric
          : types.getTypeParser(oid, format)
      : types.getTypeParser(oid, format),
};

interface BatchQuery {
  toSQL(): Pick<ReturnType<SQL["toQuery"]>, "sql" | "params">;
}

export type DatabaseClient = NodePgDatabase & {
  batch: (queries: readonly BatchQuery[]) => Promise<void>;
};

type ProviderEdgeEnv = EdgeEnv<DatabaseBinding>;

export type PlatformEnv = Omit<
  ProviderEdgeEnv,
  "CONTROL_DB" | "SHARD_0" | "SHARD_1"
> & { CONTROL_DB: Hyperdrive; SHARD_0: Hyperdrive; SHARD_1: Hyperdrive };

export const authDatabaseProvider: "pg" | "sqlite" = "pg";

class Statement {
  constructor(
    readonly database: DatabaseBinding,
    readonly source: string,
    readonly values: (
      | string
      | number
      | boolean
      | null
      | Date
      | Uint8Array
    )[] = [],
  ) {}
  bind(...values: (string | number | boolean | null | Date | Uint8Array)[]) {
    return new Statement(this.database, this.source, values);
  }
  async all<T extends QueryResultRow = QueryResultRow>() {
    return {
      results: (
        await this.database.pool.query<T>({
          text: parameterSql(this.source),
          values: this.values,
          types: queryTypes,
        })
      ).rows,
    };
  }
  async first<T extends QueryResultRow = QueryResultRow>() {
    return (await this.all<T>()).results[0] ?? null;
  }
  async run() {
    const result = await this.database.pool.query({
      text: parameterSql(this.source),
      values: this.values,
      types: queryTypes,
    });
    return { meta: { changes: result.rowCount ?? 0 } };
  }
}

export class DatabaseBinding {
  readonly client: DatabaseClient;
  constructor(readonly pool: Pool) {
    // Prevent unhandled EventEmitter errors on idle clients if Postgres restarts.
    pool.on("error", () => {});
    this.client = Object.assign(drizzle({ client: pool }), {
      batch: async (queries: readonly BatchQuery[]) => {
        await this.transaction(async (connection) => {
          for (const query of queries) {
            const { sql, params } = query.toSQL();
            await connection.query(sql, params);
          }
        });
      },
    });
  }
  prepare(source: string) {
    return new Statement(this, source);
  }
  async transaction<A>(
    action: (connection: PoolClient) => Promise<A>,
  ): Promise<A> {
    for (let retry = 0; ; retry++) {
      const connection = await this.pool.connect();
      let destroy = false;
      const onError = () => {
        destroy = true;
      };
      connection.on("error", onError);
      try {
        await connection.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
        const value = await action(connection);
        await connection.query("COMMIT");
        return value;
      } catch (error) {
        try {
          await connection.query("ROLLBACK");
        } catch {
          destroy = true;
        }
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? error.code
            : undefined;
        if (retry >= 20 || (code !== "40001" && code !== "40P01")) throw error;
      } finally {
        connection.off("error", onError);
        connection.release(destroy);
      }
    }
  }

  async batch(statements: readonly Statement[]) {
    return this.transaction(async (connection) => {
      const results = [];
      for (const statement of statements) {
        if (statement.database !== this)
          throw new Error("A batch cannot span databases");
        const result = await connection.query({
          text: parameterSql(statement.source),
          values: statement.values,
          types: queryTypes,
        });
        results.push({
          results: result.rows,
          meta: { changes: result.rowCount ?? 0 },
        });
      }
      return results;
    });
  }
}

export const connect = (binding: DatabaseBinding): DatabaseClient =>
  binding.client;

export function openDatabaseBindings(
  urls: Readonly<Record<"CONTROL_DB" | "SHARD_0" | "SHARD_1", string>>,
) {
  const bindings = new Map<string, DatabaseBinding>();
  const database = (url: string) => {
    let existing = bindings.get(url);
    if (!existing) {
      existing = new DatabaseBinding(
        new Pool({
          connectionString: url,
          max: 5,
          types: queryTypes,
          stream: () => new Socket(),
          connectionTimeoutMillis: 10000,
        }),
      );
      bindings.set(url, existing);
    }
    return existing;
  };
  const env: DatabaseEnv<DatabaseBinding> = {
    CONTROL_DB: database(urls.CONTROL_DB),
    SHARD_0: database(urls.SHARD_0),
    SHARD_1: database(urls.SHARD_1),
  };
  return {
    env,
    dispose: async () => {
      await Promise.all(
        [...bindings.values()].map((binding) => binding.pool.end()),
      );
    },
  };
}

export function openDatabaseEnv(env: PlatformEnv) {
  const database = openDatabaseBindings({
    CONTROL_DB: env.CONTROL_DB.connectionString,
    SHARD_0: env.SHARD_0.connectionString,
    SHARD_1: env.SHARD_1.connectionString,
  });
  return {
    env: { ...env, ...database.env, ...localStorageBindings(env) },
    dispose: database.dispose,
  };
}

export async function withDatabaseEnv<A>(
  env: PlatformEnv,
  action: (env: ProviderEdgeEnv) => Promise<A>,
): Promise<A> {
  const database = openDatabaseEnv(env);
  try {
    return await action(database.env);
  } finally {
    await database.dispose();
  }
}

export const sqlLeastFunction = "LEAST";
export const sqlGreatestFunction = "GREATEST";

// Native CLI calls use origin URLs; Hyperdrive's virtual host only exists in workerd.
export const localDatabaseEnv = (
  env: PlatformEnv,
  urls: Readonly<Record<string, string>>,
): PlatformEnv => ({
  ...env,
  CONTROL_DB: {
    ...env.CONTROL_DB,
    connectionString: urls.CONTROL_DB ?? env.CONTROL_DB.connectionString,
  },
  SHARD_0: {
    ...env.SHARD_0,
    connectionString: urls.SHARD_0 ?? env.SHARD_0.connectionString,
  },
  SHARD_1: {
    ...env.SHARD_1,
    connectionString: urls.SHARD_1 ?? env.SHARD_1.connectionString,
  },
});
