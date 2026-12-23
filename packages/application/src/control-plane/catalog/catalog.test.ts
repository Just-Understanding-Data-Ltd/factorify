import { Schema, SchemaAST } from "effect";
import { describe, expect, it } from "vitest";
import { CallerSchema } from "../use-case";
import { controlPlaneUseCases } from "../use-cases";
import { controlPlaneCatalog, findCatalogEntry } from "./catalog";

/** A struct input's fields by name, each as its schema AST. */
const fieldsOf = (schema: Schema.Top): ReadonlyMap<string, SchemaAST.AST> => {
  if (!SchemaAST.isObjects(schema.ast)) throw new Error("expected a struct input");
  return new Map(schema.ast.propertySignatures.map((field) => [String(field.name), field.type]));
};

describe("control-plane catalog", () => {
  it("holds every registered use case, in order, with identical metadata", () => {
    expect(controlPlaneCatalog.map((entry) => entry.id)).toEqual(controlPlaneUseCases.map((useCase) => useCase.id));
    for (const useCase of controlPlaneUseCases) {
      const entry = findCatalogEntry(useCase.id);
      expect(entry, useCase.id).toBeDefined();
      if (entry === undefined) continue;
      expect({ ...entry, input: undefined }).toEqual({
        id: useCase.id,
        area: useCase.area,
        summary: useCase.summary,
        auth: useCase.auth,
        ...(useCase.alsoFor ? { alsoFor: useCase.alsoFor } : {}),
        http: useCase.http,
        effects: useCase.effects,
        input: undefined,
      });
      // One definition: the server spreads the very same route object.
      expect(entry.http).toBe(useCase.http);
    }
  });

  it("gives clients the server's input schema, less only the caller the transport fills in", () => {
    const withCaller: Array<string> = [];
    for (const useCase of controlPlaneUseCases) {
      const entry = findCatalogEntry(useCase.id);
      if (entry === undefined || entry.input === useCase.input) continue;
      withCaller.push(useCase.id);
      const clientFields = fieldsOf(entry.input);
      const serverFields = fieldsOf(useCase.input);
      expect([...serverFields.keys()].filter((name) => !clientFields.has(name)), useCase.id).toEqual(["caller"]);
      expect(serverFields.get("caller"), useCase.id).toBe(CallerSchema.ast);
      for (const [name, ast] of clientFields) expect(serverFields.get(name), `${useCase.id}.${name}`).toBe(ast);
    }
    expect(withCaller).toEqual(["events.ingest", "workers.drain", "workers.resume"]);
  });

  it("has unique ids and routes", () => {
    const ids = controlPlaneCatalog.map((entry) => entry.id);
    const routes = controlPlaneCatalog.map((entry) => `${entry.http.method} ${entry.http.path}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(routes).size).toBe(routes.length);
  });
});
