import { rowBuilder } from "@factorify/testing";
import { agentMessages, agentSessions, agentStreamItems, agentThreads, providerCredentials, providerOAuthFlows, providerQuotas } from "./schema";

export const createProviderCredentialsFactory = rowBuilder(providerCredentials);
export const createProviderOAuthFlowsFactory = rowBuilder(providerOAuthFlows);
export const createProviderQuotasFactory = rowBuilder(providerQuotas);
export const createAgentSessionsFactory = rowBuilder(agentSessions);
export const createAgentThreadsFactory = rowBuilder(agentThreads);
export const createAgentMessagesFactory = rowBuilder(agentMessages);
export const createAgentStreamItemsFactory = rowBuilder(agentStreamItems);
