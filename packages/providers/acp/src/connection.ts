import type * as acp from "@agentclientprotocol/sdk";
import { type AgentRefusal, makeRpcConnection, type RpcConnection } from "@factorify/provider-core/node";
import type { Schema } from "effect";

export type Connection = RpcConnection<acp.AgentRequestParamsByMethod, acp.AgentNotificationParamsByMethod>;

/** What a client does with the messages an agent sends unasked. A request with no answer here is one the agent was never offered. */
export interface Listener {
  readonly onUpdate?: (params: Schema.Json | undefined) => void;
  readonly onPermission?: (params: Schema.Json | undefined) => acp.RequestPermissionResponse;
}

const UPDATE = "session/update" satisfies acp.ClientNotificationMethod;
const PERMISSION = "session/request_permission" satisfies acp.ClientRequestMethod;

export const makeConnection = ({ onUpdate, onPermission }: Listener): Connection =>
  makeRpcConnection(
    {
      onNotice: (method, params) => (method === UPDATE ? onUpdate?.(params) : undefined),
      onRequest: (method, params) => (method === PERMISSION ? onPermission?.(params) : undefined),
    },
    { jsonrpc: "2.0" },
  );

const MAX_DETAIL_CHARS = 500;

/** What an agent's error says, with the detail most agents put beside a bare "Internal error". */
export const errorText = ({ message, data }: AgentRefusal): string =>
  data === undefined || data === null ? message : `${message}: ${(typeof data === "string" ? data : JSON.stringify(data)).slice(0, MAX_DETAIL_CHARS)}`;
