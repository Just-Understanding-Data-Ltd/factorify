import type { FactoryRow } from "./types";

/** The factory that a form names before the list of factories has loaded. */
export const EXAMPLE_FACTORY = "example-editorial";

export const factoryChoices = (factories: ReadonlyArray<FactoryRow>) => factories.map(({ id, name }) => ({ value: id, label: `${name} (${id})` }));
