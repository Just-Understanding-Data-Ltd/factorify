/** Service accounts: named operator and worker tokens, each revoked on its own. Changes are audited, tokens never. */
import { Effect } from "effect";
import { ControlPlaneError } from "../schemas";
import { useCase } from "../use-case";
import * as contract from "../catalog/service-accounts";

export const listServiceAccounts = useCase({
  ...contract.listServiceAccounts,
  deps: ["serviceAccounts"],
  run: (deps) => deps.serviceAccounts.list().pipe(Effect.map((accounts) => ({ accounts }))),
});

export const createServiceAccount = useCase({
  ...contract.createServiceAccount,
  deps: ["serviceAccounts", "enterpriseRepo"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const created = yield* deps.serviceAccounts.create(input);
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "service_account.created",
        resourceType: "service_account",
        resourceId: created.account.id,
        detail: { name: created.account.name, role: created.account.role },
      });
      return { ok: true as const, ...created };
    }),
});

export const revokeServiceAccount = useCase({
  ...contract.revokeServiceAccount,
  deps: ["serviceAccounts", "enterpriseRepo"],
  run: (deps, { accountId }) =>
    Effect.gen(function* () {
      const account = yield* deps.serviceAccounts.revoke(accountId);
      if (!account) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Service account "${accountId}" not found` });
      }
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "service_account.revoked",
        resourceType: "service_account",
        resourceId: account.id,
        detail: { name: account.name },
      });
      return { ok: true as const, account };
    }),
});

export const serviceAccountUseCases = [listServiceAccounts, createServiceAccount, revokeServiceAccount] as const;
