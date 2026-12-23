import type { FactoryRow } from "./types";

/** The factory that a form is for: the one that was picked, else the first; none while there are none. */
export const chosenFactory = <F extends { readonly id: string }>(picked: string | undefined, factories: ReadonlyArray<F>): F | undefined =>
  factories.find(({ id }) => id === picked) ?? factories[0];

export const factoryChoices = (factories: ReadonlyArray<FactoryRow>) => factories.map(({ id, name }) => ({ value: id, label: `${name} (${id})` }));
