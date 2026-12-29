import { Schema, SchemaAST } from "effect";
import { describe, expect, it } from "vitest";
import { pathParameters } from "./platform/contract";
import { CallerSchema } from "./platform/use-case";
import { controlPlaneUseCases } from "./use-cases";
import { controlPlaneCatalog, controlPlaneContracts, findCatalogEntry } from "./contracts";

/** A struct input's fields by name, each as its schema AST. */
const fieldsOf = (schema: Schema.Top): ReadonlyMap<string, SchemaAST.AST> => {
  if (!SchemaAST.isObjects(schema.ast)) throw new Error("expected a struct input");
  return new Map(schema.ast.propertySignatures.map((field) => [String(field.name), field.type]));
};

const pathsOf = ({ path, alsoAt }: { readonly path: string; readonly alsoAt?: string }) => [path, ...(alsoAt === undefined ? [] : [alsoAt])];

describe("control-plane catalog", () => {
  it("holds every registered use case, in order, with identical metadata", () => {
    expect(controlPlaneCatalog.map((entry) => entry.id)).toEqual(controlPlaneUseCases.map((useCase) => useCase.id));
    for (const useCase of controlPlaneUseCases) {
      const entry = findCatalogEntry(useCase.id);
      expect(entry, useCase.id).toBeDefined();
      if (entry === undefined) continue;
      expect(useCase).toMatchObject({ ...entry, input: useCase.input });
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
    expect(withCaller).toEqual(["workers.drain", "workers.resume"]);
  });

  it("has unique ids and routes", () => {
    const ids = controlPlaneCatalog.map((entry) => entry.id);
    const routes = controlPlaneCatalog.flatMap(({ http }) => pathsOf(http).map((path) => `${http.method} ${path}`));
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it("holds every contract an area file has, so none is offered to clients without being served", () => {
    const isContract = Schema.is(Schema.Struct({ id: Schema.String, http: Schema.Struct({ path: Schema.String }) }));
    const written = Object.values(controlPlaneContracts).flatMap((area) => Object.values<object>(area).filter(isContract));
    expect(written.map(({ id }) => id).sort()).toEqual(controlPlaneCatalog.map((entry) => entry.id).sort());
  });

  it("says which operations undo or remove something, and which may set paid work going", () => {
    const having = (effect: "destructive" | "spends") =>
      controlPlaneCatalog.filter(({ effects, http }) => effects[effect] && http.method !== "DELETE").map(({ id }) => id);
    expect(having("destructive")).toEqual([
      "runs.resume",
      "runs.cancel",
      "runs.terminate",
      "signals.send",
      "factories.resetWorkflowView",
      "factories.resetReviewSettings",
      "factories.resetApproval",
      "supervisors.stop",
      "proposals.cancel",
      "approvals.resolve",
      "outboundWebhooks.rotateSecret",
    ]);
    expect(having("spends")).toEqual([
      "schedules.create",
      "schedules.trigger",
      "schedules.update",
      "runs.spawnChild",
      "runs.resume",
      "signals.send",
      "supervisors.lookNow",
      "supervisors.turn",
      "supervisors.makeAgain",
      "proposals.create",
      "workers.askWait",
      "queues.push",
      "queues.pushCsv",
      "queues.proposeTopics",
      "approvals.resolve",
      "webhooks.ingest",
      "webhooks.test",
    ]);
  });

  it("takes every parameter in a route's path as an input", () => {
    for (const { id, http, input } of controlPlaneCatalog) {
      const parameters = pathsOf(http).flatMap(pathParameters);
      expect([...fieldsOf(input).keys()], id).toEqual(expect.arrayContaining(parameters));
    }
  });

  it("tells a worker that a call about an attempt it does not hold is refused", () => {
    const silent = controlPlaneCatalog.filter(({ area, http, input }) => area === "workers" && fieldsOf(input).has("attempt") && !http.otherStatuses?.[409]);
    // A renewal answers `renewed` false instead.
    expect(silent.map(({ id }) => id)).toEqual(["workers.renewLease"]);
  });
});
