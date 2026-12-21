/**
 * Service accounts of the control plane: named tokens, each an operator's or a worker's, that can be
 * revoked one at a time. A token is shown once, when it is created; the database holds its hash.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Data, Effect } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { serviceAccounts } from "./schema.control-plane";

export type ServiceAccountRole = (typeof serviceAccounts.$inferSelect)["role"];

/** An account as anyone may see it: never its hash. */
export type ServiceAccount = Omit<typeof serviceAccounts.$inferSelect, "token_sha256" | "tenant_id">;

export class ServiceAccountError extends Data.TaggedError("ServiceAccountError")<{
  readonly code: "bad_request" | "conflict" | "db_error";
  readonly message: string;
}> {}

/** How a service account's token starts, so a leaked one is easy to recognise. */
const TOKEN_PREFIX = "fcp_";
/** last_used_at moves at most this often, so a busy worker does not write on every call. */
const LAST_USED_EVERY_MS = 60_000;

// The token is 256 random bits, so a plain hash cannot be reversed by guessing.
const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

const PUBLIC_COLUMNS = {
  id: serviceAccounts.id,
  name: serviceAccounts.name,
  role: serviceAccounts.role,
  created_at: serviceAccounts.created_at,
  last_used_at: serviceAccounts.last_used_at,
  revoked_at: serviceAccounts.revoked_at,
} as const;

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, ServiceAccountError> =>
  Effect.try({
    try: body,
    catch: (err) => new ServiceAccountError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

export const makeServiceAccounts = (db: ControlPlaneSqlite) => ({
  /** Every account, revoked ones included, newest first. */
  list: (): Effect.Effect<ReadonlyArray<ServiceAccount>, ServiceAccountError> =>
    attempt("all", () => db
        .select(PUBLIC_COLUMNS)
        .from(serviceAccounts)
        .orderBy(desc(serviceAccounts.created_at))
        .all()),

  /** Create an account and its token, which is returned here and nowhere else. */
  create: (input: {
    readonly name: string;
    readonly role: ServiceAccountRole;
  }): Effect.Effect<{ readonly account: ServiceAccount; readonly tokenOnce: string }, ServiceAccountError> =>
    Effect.gen(function* () {
      const name = input.name.trim();
      if (!/^[\w .@-]{1,64}$/.test(name)) {
        return yield* new ServiceAccountError({
          code: "bad_request",
          message: "A service account's name is 1 to 64 letters, digits, spaces or . _ - @",
        });
      }
      const tokenOnce = `${TOKEN_PREFIX}${Buffer.from(randomBytes(32)).toString("base64url")}`;
      const account = yield* attempt("get", () =>
        db.transaction(
          (tx) => {
            const taken = tx
              .select({ id: serviceAccounts.id })
              .from(serviceAccounts)
              .where(and(eq(serviceAccounts.name, name), isNull(serviceAccounts.revoked_at)))
              .get();
            if (taken) return undefined;
            return tx
              .insert(serviceAccounts)
              .values({
                id: `sa_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
                name,
                role: input.role,
                token_sha256: hashToken(tokenOnce),
                created_at: new Date().toISOString(),
              })
              .returning()
              .get();
          },
          { behavior: "immediate" },
        ),
      );
      if (!account) {
        return yield* new ServiceAccountError({
          code: "conflict",
          message: `A service account named "${name}" is active; revoke it first or pick another name`,
        });
      }
      const { id, role, created_at, last_used_at, revoked_at } = account;
      return { account: { id, name: account.name, role, created_at, last_used_at, revoked_at }, tokenOnce };
    }),

  /** Stop an account's token working at once. Undefined for an unknown account; one already revoked keeps its time. */
  revoke: (id: string): Effect.Effect<ServiceAccount | undefined, ServiceAccountError> =>
    attempt("tx", () =>
      db.transaction(
        (tx) => {
          tx.update(serviceAccounts)
            .set({ revoked_at: new Date().toISOString() })
            .where(and(eq(serviceAccounts.id, id), isNull(serviceAccounts.revoked_at)))
            .run();
          return tx.select(PUBLIC_COLUMNS).from(serviceAccounts).where(eq(serviceAccounts.id, id)).get();
        },
        { behavior: "immediate" },
      ),
    ),

  /** The active account a token belongs to, noting that it was used. */
  authenticate: (token: string): Effect.Effect<ServiceAccount | undefined, ServiceAccountError> =>
    attempt("get", () => {
      if (!token.startsWith(TOKEN_PREFIX)) return undefined;
      const account = db
        .select(PUBLIC_COLUMNS)
        .from(serviceAccounts)
        .where(and(eq(serviceAccounts.token_sha256, hashToken(token)), isNull(serviceAccounts.revoked_at)))
        .get();
      const now = Date.now();
      if (account && (account.last_used_at === null || Date.parse(account.last_used_at) <= now - LAST_USED_EVERY_MS)) {
        db.update(serviceAccounts).set({ last_used_at: new Date(now).toISOString() }).where(eq(serviceAccounts.id, account.id)).run();
      }
      return account;
    }),
});

export type ServiceAccounts = ReturnType<typeof makeServiceAccounts>;
