import { rowBuilder } from "@factorify/testing";
import { agentSessions, agentThreads, providerOAuthFlows } from "./schema";

export const createProviderOAuthFlowsFactory = rowBuilder(providerOAuthFlows);
export const createAgentSessionsFactory = rowBuilder(agentSessions);
export const createAgentThreadsFactory = rowBuilder(agentThreads);
