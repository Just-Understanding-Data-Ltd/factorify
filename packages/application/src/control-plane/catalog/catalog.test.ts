import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Schema, SchemaAST } from "effect";
import { describe, expect, it } from "vitest";
import { CallerSchema } from "../use-case";
import { controlPlaneUseCases } from "../use-cases";
import { controlPlaneCatalog, controlPlaneContracts, findCatalogEntry } from "./catalog";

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
    expect(withCaller).toEqual(["events.ingest", "workers.drain", "workers.resume"]);
  });

  it("has unique ids and routes", () => {
    const ids = controlPlaneCatalog.map((entry) => entry.id);
    const routes = controlPlaneCatalog.map((entry) => `${entry.http.method} ${entry.http.path}`);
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
      "approvals.resolve",
    ]);
    expect(having("spends")).toEqual([
      "schedules.create",
      "schedules.trigger",
      "schedules.update",
      "runs.spawnChild",
      "runs.resume",
      "signals.send",
      "bandits.triggerGepa",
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
      const parameters = Array.from(http.path.matchAll(/:([A-Za-z]+)/g), (match) => match[1]);
      expect([...fieldsOf(input).keys()], id).toEqual(expect.arrayContaining(parameters));
    }
  });

  it("tells a worker that a call about an attempt it does not hold is refused", () => {
    const silent = controlPlaneCatalog.filter(({ area, http, input }) => area === "workers" && fieldsOf(input).has("attempt") && !http.otherStatuses?.[409]);
    // A renewal answers `renewed` false instead.
    expect(silent.map(({ id }) => id)).toEqual(["workers.renewLease"]);
  });

  // A CLI or browser that imports the catalog must not pull in the SQLite store, repositories or Node.
  it("reaches only effect and browser-safe modules", () => {
    const repoRoot = resolve(import.meta.dirname, "../../../../..");
    const packageEntry = (specifier: string): string => {
      const [, scope, name = "", subpath] = /^@(factorify|domains)\/([^/]+)(?:\/(.+))?$/.exec(specifier) ?? [];
      const provider = /^provider-(.+)$/.exec(name)?.[1];
      const dir = scope === "domains" ? `packages/domains/${name}` : provider ? `packages/providers/${provider}` : `packages/${name}`;
      const { exports } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ exports: Schema.Record(Schema.String, Schema.String) })))(
        readFileSync(resolve(repoRoot, dir, "package.json"), "utf8"),
      );
      const target = exports[subpath ? `./${subpath}` : "."];
      if (!target) throw new Error(`cannot resolve ${specifier}`);
      return resolve(repoRoot, dir, target);
    };
    const seen = new Set<string>();
    const externals = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      for (const [, typeOnly, specifier] of source.matchAll(/^(?:import|export)(\s+type)?[^"']*?from\s+["']([^"']+)["']/gm)) {
        if (!specifier || typeOnly) continue;
        if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier.endsWith(".ts") ? specifier : `${specifier}.ts`));
        else if (/^@(factorify|domains)\//.test(specifier)) visit(packageEntry(specifier));
        else externals.add(specifier);
      }
    };
    visit(resolve(import.meta.dirname, "index.ts"));
    expect([...externals].sort()).toEqual(["effect"]);
    const reached = [...seen].map((file) => file.slice(repoRoot.length + 1));
    expect(reached.filter((file) => /\/db\/|use-cases\/|use-case\.ts$|sqlite/.test(file))).toEqual([]);
  });
});
