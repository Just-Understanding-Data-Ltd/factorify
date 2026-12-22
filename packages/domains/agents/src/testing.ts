import { rowBuilder } from "@tx-agent-kit/testing";
import { agentSessions, agentThreads, providerOAuthFlows } from "./schema";

export const createProviderOAuthFlowsFactory = rowBuilder(providerOAuthFlows);
export const createAgentSessionsFactory = rowBuilder(agentSessions);
export const createAgentThreadsFactory = rowBuilder(agentThreads);
