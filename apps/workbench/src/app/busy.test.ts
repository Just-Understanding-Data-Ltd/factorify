/** Every flag that says something is being sent, in the state of every component. */
import { Schema } from "effect";
import { Component } from "effect/ui";
import { expect, it } from "vitest";

const modules = import.meta.glob(["../**/*.ts", "!../**/*.test.ts", "!../main.ts"], { eager: true });

/** The flags of a state whose name says that something is under way, at any depth, and whether history leaves each out. */
const flagsIn = (ast: Schema.Top["ast"]): ReadonlyArray<{ readonly name: string; readonly isLeftOut: boolean }> =>
  ast._tag !== "Objects"
    ? []
    : ast.propertySignatures.flatMap(({ name, type }) =>
        type._tag === "Boolean" && /^(is)?busy$|ing$/i.test(String(name)) ? [{ name: String(name), isLeftOut: type.encoding !== undefined }] : flagsIn(type),
      );

/** No answer ends these: they say that a dialog is open, or end by themselves. */
const NO_ANSWER = ["BanditsPage.isAsking", "ProvidersPage.isAdding", "WorkflowsPage.isStarting", "AgentThread.isSettling", "ToastProvider.hovering"];

it("is a `Busy`, or the page would wait for ever for whoever goes back to it", () => {
  const flags = Object.values(modules)
    .flatMap((module) => (typeof module === "object" && module !== null ? Object.entries(module) : []))
    .flatMap(([name, component]) =>
      Component.isComponent(component) && component.definition.restore !== false ? flagsIn(component.model.ast).map((flag) => ({ ...flag, name: `${name}.${flag.name}` })) : [],
    );
  expect(flags.filter(({ isLeftOut }) => isLeftOut).length).toBeGreaterThan(15);
  expect(flags.flatMap(({ name, isLeftOut }) => (isLeftOut || NO_ANSWER.includes(name) ? [] : [name]))).toEqual([]);
});
