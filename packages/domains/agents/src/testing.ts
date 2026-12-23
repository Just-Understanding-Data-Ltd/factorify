import { rowBuilder } from "@factorify/testing";
import { agentSessions, providerOAuthFlows } from "./schema";

export const createProviderOAuthFlowsFactory = rowBuilder(providerOAuthFlows);
export const createAgentSessionsFactory = rowBuilder(agentSessions);
