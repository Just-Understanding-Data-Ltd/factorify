import { Schema } from "effect";
import { contract, DELETE, WRITE } from "./contract";

export const listServiceAccounts = contract({
  id: "serviceAccounts.list",
  summary: "List the service accounts with their role and when each was last used or revoked; tokens are never shown.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/service-accounts" },
  input: Schema.Struct({}),
});

export const createServiceAccount = contract({
  id: "serviceAccounts.create",
  summary: "Create a named operator or worker token. The token is in this answer only.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/service-accounts",
    successStatus: 201,
    otherStatuses: { 409: "An account of that name is active: revoke it first" },
  },
  input: Schema.Struct({ name: Schema.String, role: Schema.Literals(["operator", "worker"]) }),
  effects: WRITE,
});

export const revokeServiceAccount = contract({
  id: "serviceAccounts.revoke",
  summary: "Revoke a service account, so its token stops working at once.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/service-accounts/:accountId" },
  input: Schema.Struct({ accountId: Schema.String }),
  effects: DELETE,
});

export const contracts = [listServiceAccounts, createServiceAccount, revokeServiceAccount] as const;
