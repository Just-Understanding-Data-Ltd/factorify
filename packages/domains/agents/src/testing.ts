// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { agents } from "./schema";
import {
  agentMessages,
  agentSessions,
  agentStreamItems,
  agentThreads,
  providerCredentials,
  providerOAuthFlows,
  providerQuotas,
} from "./schema.control-plane";

export const agentsFactory = makeTableFactory(agents, {
  required: ["tenantId"],
});

export const createAgentsFactory = agentsFactory.buildInsert;

export const providerCredentialsFactory = makeTableFactory(providerCredentials);

export const createProviderCredentialsFactory = providerCredentialsFactory.buildInsert;

export const providerOAuthFlowsFactory = makeTableFactory(providerOAuthFlows);

export const createProviderOAuthFlowsFactory = providerOAuthFlowsFactory.buildInsert;

export const agentMessagesFactory = makeTableFactory(agentMessages);

export const createAgentMessagesFactory = agentMessagesFactory.buildInsert;

export const agentStreamItemsFactory = makeTableFactory(agentStreamItems);

export const createAgentStreamItemsFactory = agentStreamItemsFactory.buildInsert;

export const providerQuotasFactory = makeTableFactory(providerQuotas);

export const createProviderQuotasFactory = providerQuotasFactory.buildInsert;
export const agentSessionsFactory = makeTableFactory(agentSessions);

export const createAgentSessionsFactory = agentSessionsFactory.buildInsert;

export const agentThreadsFactory = makeTableFactory(agentThreads);

export const createAgentThreadsFactory = agentThreadsFactory.buildInsert;

export const testFactories = {
  "agents": createAgentsFactory,
  "provider_credentials": createProviderCredentialsFactory,
  "provider_oauth_flows": createProviderOAuthFlowsFactory,
  "agent_messages": createAgentMessagesFactory,
  "agent_stream_items": createAgentStreamItemsFactory,
  "provider_quotas": createProviderQuotasFactory,
  "agent_sessions": createAgentSessionsFactory,
  "agent_threads": createAgentThreadsFactory,
};
