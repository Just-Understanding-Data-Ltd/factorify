/** What this provider and `codex app-server` send each other, in the types Codex generates. */
import type { RpcConnection } from "@factorify/provider-core/node";
import type { ClientNotification } from "./generated/ClientNotification";
import type { ClientRequest } from "./generated/ClientRequest";

type Requests = { readonly [R in ClientRequest as R["method"]]: R["params"] };
export type Method = keyof Requests;
export type ParamsOf<M extends Method> = Requests[M];

export type Connection = RpcConnection<Requests, { readonly [N in ClientNotification as N["method"]]: undefined }>;
