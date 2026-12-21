/** The search params that decide which runs the annotate queue lists. */
export interface AnnotateQueueFilter {
  readonly factory?: string | undefined;
  readonly unannotatedOnly?: string | undefined;
}

/**
 * Search params for the next run in the queue. Moving on from a run (the Next button, the
 * N hotkey, or auto-advance after a verdict) keeps the operator in the queue they filtered.
 */
export const annotateQueueSearch = (filter: AnnotateQueueFilter): { factory?: string; unannotatedOnly?: string } => ({
  ...(filter.factory ? { factory: filter.factory } : {}),
  ...(filter.unannotatedOnly ? { unannotatedOnly: filter.unannotatedOnly } : {}),
});
