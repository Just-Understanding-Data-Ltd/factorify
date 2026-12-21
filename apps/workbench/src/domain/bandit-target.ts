/**
 * The factory the bandits page's Sample and Create Candidate actions act on: the one the page is
 * filtered to, else the first factory, else none.
 */
export const banditTargetFactory = (
  filteredFactory: string | undefined,
  factories: ReadonlyArray<{ readonly id: string }>,
): string | null => filteredFactory ?? factories[0]?.id ?? null;
