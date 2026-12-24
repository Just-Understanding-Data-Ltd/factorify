import { workflowKey } from "@factorify/sdk/protocol";
import type { FactoryRow } from "./types";

/** The factory that a form is for: the one that was picked, else the first; none while there are none. */
export const chosenFactory = <F extends { readonly id: string }>(picked: string | undefined, factories: ReadonlyArray<F>): F | undefined =>
  factories.find(({ id }) => id === picked) ?? factories[0];

/** The factories by name, and those that share theirs with another by their id as well. */
export const factoryChoices = (factories: ReadonlyArray<FactoryRow>) =>
  factories.map(({ id, name }) => ({ value: id, label: factories.some((other) => other.id !== id && other.name === name) ? `${name} (${id})` : name }));

/** The workflow that makes its runs. Without one it can take none. */
export const workflowOf = ({ workflow_name: name, workflow_version: version }: FactoryRow): string | null => (name && version ? workflowKey({ name, version }) : null);
