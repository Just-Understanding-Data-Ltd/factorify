import { expect, it } from "vitest";
import { operations, type Operation } from "@tx-agent-kit/application";
import { cliCatalog, coerceCliFieldValue, findCliOperationById, stringFieldNames } from "./catalog";

const cliOperation = (id: string): Operation => {
  const operation = findCliOperationById(id, operations);
  if (!operation) throw new Error(`No CLI operation ${id}`);
  return operation;
};

it("does not hide remote optional-module commands using local module configuration", () => {
  const operation = operations.find((op) => op.id === "createWorkspace");
  if (!operation) throw new Error("No createWorkspace operation");
  const remoteModule = { ...operation, module: "campaigns" };
  expect(cliCatalog([remoteModule])).toEqual([remoteModule]);
  expect(
    cliCatalog([
      { ...remoteModule, surfaces: { cli: "Browser-only administration" } },
    ]),
  ).toEqual([]);
});

// Only six id names were string-only, so `--run-id 123` or `--factory-id 2024` sent a number
// that the operation's string schema refused, and `--arm-id 007` lost its leading zeros.
it("keeps every id field a string while still coercing numeric fields", () => {
  for (const field of ["runId", "factoryId", "queueId", "armId", "organizationId", "id"]) {
    expect(coerceCliFieldValue(field, "007")).toBe("007");
    expect(coerceCliFieldValue(field, "2024")).toBe("2024");
  }
  expect(coerceCliFieldValue("limit", "25")).toBe(25);
  expect(coerceCliFieldValue("paid", "true")).toBe(true);
});

// Flag values were typed from their text alone, so a string field could not be set by flag:
// --criteria-json '[...]' sent an array and --rubric-version 2 sent a number, both refused.
it("keeps a value as text when the operation declares the field a string", () => {
  const strings = stringFieldNames(cliOperation("rubrics_create"));
  expect(strings.has("criteriaJson")).toBe(true);
  expect(strings.has("passThreshold")).toBe(false);
  expect(coerceCliFieldValue("criteriaJson", '[{"id":"hook"}]', strings)).toBe('[{"id":"hook"}]');
  expect(coerceCliFieldValue("version", "2", strings)).toBe("2");
  expect(coerceCliFieldValue("passThreshold", "80", strings)).toBe(80);
});

// Optional fields are `anyOf: [{type: "string"}, {type: "null"}]`, which only a bare
// `type: "string"` check missed, so `rubrics_update --criteria-json '{"a":1}'` sent an object,
// `--version 2` sent a number and `rubrics_list --cursor 10` sent 10, each refused by the schema.
it("keeps optional string fields as text", () => {
  const update = stringFieldNames(cliOperation("rubrics_update"));
  expect(update.has("criteriaJson")).toBe(true);
  expect(update.has("version")).toBe(true);
  expect(update.has("passThreshold")).toBe(false);
  expect(coerceCliFieldValue("criteriaJson", '{"a":1}', update)).toBe('{"a":1}');
  expect(coerceCliFieldValue("version", "2", update)).toBe("2");
  expect(coerceCliFieldValue("passThreshold", "80", update)).toBe(80);

  const list = stringFieldNames(cliOperation("rubrics_list"));
  expect(list.has("cursor")).toBe(true);
  expect(list.has("sortOrder")).toBe(true);
  expect(list.has("limit")).toBe(false);
  expect(coerceCliFieldValue("cursor", "10", list)).toBe("10");
  expect(coerceCliFieldValue("limit", "10", list)).toBe(10);
});
