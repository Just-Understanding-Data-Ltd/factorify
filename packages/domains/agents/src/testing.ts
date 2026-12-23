import { rowBuilder } from "@factorify/testing";
import { agentMessages, agentSessions, agentStreamItems, agents, providerCredentials, providerOAuthFlows } from "./schema";

export const createProviderCredentialsFactory = rowBuilder(providerCredentials);
export const createProviderOAuthFlowsFactory = rowBuilder(providerOAuthFlows);
export const createAgentSessionsFactory = rowBuilder(agentSessions);
export const createAgentMessagesFactory = rowBuilder(agentMessages);
export const createAgentStreamItemsFactory = rowBuilder(agentStreamItems);
export const createAgentsFactory = rowBuilder(agents);
