import { Schema } from "effect";
import { AgentProtocolSchema } from "@tx-agent-kit/application/control-plane/schemas";

const isAgentProtocol = Schema.is(AgentProtocolSchema);

/**
 * The protocol field of an agent turn. The control plane already uses the session's own protocol
 * when none is sent, so the drawer only sends one the operator picked in the composer.
 */
export const turnProtocolField = (drawer: {
  readonly protocol: string;
  readonly protocolChosen: boolean;
}): { readonly protocol?: typeof AgentProtocolSchema.Type } =>
  drawer.protocolChosen && isAgentProtocol(drawer.protocol) ? { protocol: drawer.protocol } : {};
