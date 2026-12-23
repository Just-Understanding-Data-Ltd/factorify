import { getTableColumns } from "drizzle-orm";
import { expect, it } from "vitest";
import { agentMessages, agentSessions, agentStreamItems } from "./schema";
import { AgentMessageSchema, AgentSessionSchema, AgentStreamItemSchema } from "./transcript-row-schemas";

it("names every column of a table that is served", () => {
  const columnsOf = (schema: { readonly fields: object }) => Object.keys(schema.fields).sort();
  expect(columnsOf(AgentSessionSchema)).toEqual(Object.keys(getTableColumns(agentSessions)).sort());
  expect(columnsOf(AgentMessageSchema)).toEqual(Object.keys(getTableColumns(agentMessages)).sort());
  expect(columnsOf(AgentStreamItemSchema)).toEqual(Object.keys(getTableColumns(agentStreamItems)).sort());
});
