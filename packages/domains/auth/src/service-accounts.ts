/**
 * Service accounts of the control plane: named tokens, each an operator's or a worker's, that can be
 * revoked one at a time. A token is shown once, when it is created; the database holds its hash.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction, newHexId, refuse } from "@factorify/runtime";
import { serviceAccounts } from "./schema";
import type { ServiceAccount } from "./service-account-schema";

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

/** When the use of an account, by its id, was last noted, or tried to be: a write waits for the lock, so one that failed is not tried again at every call. */
const triedToNote = new Map<string, number>();

export const makeServiceAccounts = (db: ControlPlaneSqlite) => ({
  /** Every account, revoked ones included, newest first. */
  list: (): Effect.Effect<ReadonlyArray<ServiceAccount>, ControlPlaneError> =>
    attempt("all", () => db
        .select(PUBLIC_COLUMNS)
        .from(serviceAccounts)
        .orderBy(desc(serviceAccounts.created_at))
        .all()),

  /** Create an account and its token, which is returned here and nowhere else. */
  create: (input: {
    readonly name: string;
    readonly role: ServiceAccount["role"];
  }): Effect.Effect<{ readonly account: ServiceAccount; readonly tokenOnce: string }, ControlPlaneError> =>
    Effect.gen(function* () {
      const name = input.name.trim();
      if (!/^[\w .@-]{1,64}$/.test(name)) {
        return yield* refuse("bad_request", "A service account's name is 1 to 64 letters, digits, spaces or . _ - @");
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
                id: newHexId("sa"),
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
        return yield* refuse("conflict", `A service account named "${name}" is active; revoke it first or pick another name`);
      }
      const { id, role, created_at, last_used_at, revoked_at } = account;
      return { account: { id, name: account.name, role, created_at, last_used_at, revoked_at }, tokenOnce };
    }),

  /** Stop an account's token working at once. Undefined for an unknown account; one already revoked keeps its time. */
  revoke: (id: string): Effect.Effect<ServiceAccount | undefined, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      tx.update(serviceAccounts)
        .set({ revoked_at: new Date().toISOString() })
        .where(and(eq(serviceAccounts.id, id), isNull(serviceAccounts.revoked_at)))
        .run();
      return tx.select(PUBLIC_COLUMNS).from(serviceAccounts).where(eq(serviceAccounts.id, id)).get();
    }),

  /**
   * The active account a token belongs to, noting that it was used. The note may fail, as when somebody else holds
   * the write lock or the disk is full: the token is still its owner's.
   */
  authenticate: (token: string): Effect.Effect<ServiceAccount | undefined, ControlPlaneError> =>
    Effect.gen(function* () {
      if (!token.startsWith(TOKEN_PREFIX)) return undefined;
      const account = yield* attempt("get", () => db
        .select(PUBLIC_COLUMNS)
        .from(serviceAccounts)
        .where(and(eq(serviceAccounts.token_sha256, hashToken(token)), isNull(serviceAccounts.revoked_at)))
        .get());
      const now = Date.now();
      if (account && Math.max(triedToNote.get(account.id) ?? 0, Date.parse(account.last_used_at ?? "1970-01-01")) <= now - LAST_USED_EVERY_MS) {
        triedToNote.set(account.id, now);
        yield* attempt("run", () => db.update(serviceAccounts).set({ last_used_at: new Date(now).toISOString() }).where(eq(serviceAccounts.id, account.id)).run()).pipe(Effect.ignore);
      }
      return account;
    }),
});

export type ServiceAccounts = ReturnType<typeof makeServiceAccounts>;
