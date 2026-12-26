/** What keeps the record of a clean-up short, and what it chooses to remove. Plain rules, for the workflow and the machine alike. */
import {
  type Batch,
  CLEANUP_LIMITS,
  type CleanupEnd,
  type Counted,
  type DiskCleanupInput,
  type DiskPlan,
  type KeptReason,
  type Place,
  type Refusal,
  type RuleLook,
  shortPath,
  type Tally,
  tallyKept,
  type Worktree,
  type WorktreeCleanupInput,
  type WorktreePlan,
} from "./plan";

/**
 * What goes: every place that may go anyway, and of those that may go only while space is low, the longest unchanged
 * first, until with all the others `need` bytes are free.
 */
export const choosePlaces = <P extends Place>(places: ReadonlyArray<P>, need: number): { readonly chosen: ReadonlyArray<P>; readonly notNeeded: ReadonlyArray<P> } => {
  const oldestFirst = [...places].sort((one, other) => one.newestMs - other.newestMs);
  let freed = oldestFirst.reduce((sum, { bytes, onlyBecauseLow }) => (onlyBecauseLow ? sum : sum + bytes), 0);
  const chosen: Array<P> = [];
  const notNeeded: Array<P> = [];
  for (const place of oldestFirst) {
    if (!place.onlyBecauseLow) chosen.push(place);
    else if (freed < need) {
      chosen.push(place);
      freed += place.bytes;
    } else notNeeded.push(place);
  }
  return { chosen, notNeeded };
};

/** Tallies of several looks as one. */
export const mergeTallies = (lists: ReadonlyArray<ReadonlyArray<Tally>>): ReadonlyArray<Tally> => {
  const byReason = new Map<KeptReason, Tally>();
  for (const { reason, count, bytes, examples } of lists.flat()) {
    const before = byReason.get(reason);
    byReason.set(reason, before ? { reason, count: before.count + count, bytes: before.bytes + bytes, examples: [...before.examples, ...examples].slice(0, CLEANUP_LIMITS.examplesPerReason) } : { reason, count, bytes, examples });
  }
  return [...byReason.values()];
};

/** Room for the tally of what did not fit, which is added once the rest of a plan is measured. */
const TALLY_ROOM = 1_500;

const shortRefusal = ({ code, message }: Refusal): Refusal => ({ code: shortPath(code, 100), message: shortPath(message, CLEANUP_LIMITS.messageChars) });

const shortRule = ({ refused, ...rule }: RuleLook): RuleLook => ({
  ...rule,
  rule: shortPath(rule.rule, CLEANUP_LIMITS.pathChars),
  root: shortPath(rule.root, CLEANUP_LIMITS.pathChars),
  ...(refused ? { refused: shortRefusal(refused) } : {}),
});

/** As many items as fit into `room` characters, and no more than a plan names, in their order. */
const fitting = <A>(items: ReadonlyArray<A>, room: number): { readonly fits: ReadonlyArray<A>; readonly over: ReadonlyArray<A> } => {
  let chars = 2;
  let fits = 0;
  for (const item of items) {
    const more = JSON.stringify(item).length + 1;
    if (fits === CLEANUP_LIMITS.placesPerPlan || chars + more > room) break;
    chars += more;
    fits += 1;
  }
  return { fits: items.slice(0, fits), over: items.slice(fits) };
};

const tooLong = (text: string): boolean => text.length > CLEANUP_LIMITS.pathChars;

/**
 * A plan kept within its characters, with what it names in its order. What is too long to be written down whole stays
 * as odd_name, since it could not be named exactly, and what does not fit stays as over_limit, for a later clean-up.
 */
const bounded = <P extends { readonly rules: ReadonlyArray<RuleLook>; readonly kept: ReadonlyArray<Tally>; readonly refused?: Refusal }, A>(
  plan: P,
  items: ReadonlyArray<A>,
  { isOdd, keptAs }: { readonly isOdd: (item: A) => boolean; readonly keptAs: (item: A, reason: KeptReason) => { readonly reason: KeptReason; readonly bytes: number; readonly path: string } },
): { readonly plan: P; readonly items: ReadonlyArray<A> } => {
  const odd = items.filter(isOdd);
  const rest: P = {
    ...plan,
    rules: plan.rules.map(shortRule),
    kept: mergeTallies([plan.kept, tallyKept(odd.map((item) => keptAs(item, "odd_name")))]),
    ...(plan.refused ? { refused: shortRefusal(plan.refused) } : {}),
  };
  const { fits, over } = fitting(
    items.filter((item) => !isOdd(item)),
    CLEANUP_LIMITS.planChars - JSON.stringify(rest).length - TALLY_ROOM,
  );
  return { plan: { ...rest, kept: mergeTallies([rest.kept, tallyKept(over.map((item) => keptAs(item, "over_limit")))]) }, items: fits };
};

/** A plan of a disk kept within its characters. */
export const diskPlanOf = ({ places, ...plan }: DiskPlan): DiskPlan => {
  const done = bounded(plan, places, { isOdd: ({ rule, path }) => tooLong(rule) || tooLong(path), keptAs: ({ path, bytes }, reason) => ({ reason, bytes, path }) });
  return { ...done.plan, places: done.items };
};

/** A plan of worktrees kept within its characters. */
export const worktreePlanOf = ({ worktrees, ...plan }: WorktreePlan): WorktreePlan => {
  const done = bounded(plan, worktrees, {
    isOdd: ({ repo, path, branch, head }: Worktree) => [repo, path, branch, head].some(tooLong),
    keptAs: ({ path }, reason) => ({ reason, bytes: 0, path }),
  });
  return { ...done.plan, worktrees: done.items };
};

/** Items in their order, `size` at a time. */
export const chunksOf = <A>(items: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, at) => items.slice(at * size, (at + 1) * size));

/** The places of a plan, a batch at a time. */
export const batchesOf = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> => chunksOf(items, CLEANUP_LIMITS.placesPerBatch);

const counted = (places: ReadonlyArray<{ readonly bytes: number }>): Counted => ({ count: places.length, bytes: places.reduce((sum, { bytes }) => sum + bytes, 0) });

const sumOf = (batches: ReadonlyArray<Batch>): Counted => ({
  count: batches.reduce((sum, { removed }) => sum + removed.count, 0),
  bytes: batches.reduce((sum, { removed }) => sum + removed.bytes, 0),
});

/**
 * Which rules a clean-up looked with, by their fingerprints, and of the new ones those that it only planned with and
 * those that it could not look with, because its plan or the rule was refused.
 */
const looksOf = (rules: ReadonlyArray<{ readonly name: string; readonly fingerprint: string; readonly firstLook: boolean }>, plan: { readonly rules: ReadonlyArray<RuleLook>; readonly refused?: Refusal }) => {
  const lookedWith = new Set(plan.refused ? [] : plan.rules.flatMap(({ rule, refused }) => (refused === undefined ? [rule] : [])));
  const isNew = rules.filter(({ firstLook }) => firstLook);
  return {
    firstLook: isNew.filter(({ name }) => lookedWith.has(name)).map(({ name }) => name),
    firstLookOwed: isNew.filter(({ name }) => !lookedWith.has(name)).map(({ name }) => name),
    looked: rules.filter(({ name }) => lookedWith.has(name)).map(({ fingerprint }) => fingerprint),
  };
};

/** What a clean-up of a disk came to. */
export const endOfDisk = ({ host, trigger, apply, paths }: DiskCleanupInput, plan: DiskPlan, batches: ReadonlyArray<Batch>): CleanupEnd => {
  const before = plan.disk?.freeBytes ?? null;
  return {
    host,
    trigger,
    applied: apply && plan.refused === undefined,
    planned: counted(plan.places),
    removed: sumOf(batches),
    kept: mergeTallies([plan.kept, ...batches.map(({ kept }) => kept)]),
    failed: batches.reduce((sum, { failedInAll }) => sum + failedInAll, 0),
    ...(plan.refused ? { refused: plan.refused } : {}),
    freeBytesBefore: before,
    freeBytesAfter: batches.at(-1)?.freeBytesAfter ?? before,
    ...looksOf(paths, plan),
  };
};

/** What a clean-up of worktrees came to. Their size is not measured, so its bytes are 0. */
export const endOfWorktrees = ({ host, trigger, apply, repos }: WorktreeCleanupInput, plan: WorktreePlan, batches: ReadonlyArray<Batch>): CleanupEnd => ({
  host,
  trigger,
  applied: apply && plan.refused === undefined,
  planned: { count: plan.worktrees.length, bytes: 0 },
  removed: sumOf(batches),
  kept: mergeTallies([plan.kept, ...batches.map(({ kept }) => kept)]),
  failed: batches.reduce((sum, { failedInAll }) => sum + failedInAll, 0),
  ...(plan.refused ? { refused: plan.refused } : {}),
  freeBytesBefore: null,
  freeBytesAfter: null,
  ...looksOf(
    repos.map(({ repo, fingerprint, firstLook }) => ({ name: repo, fingerprint, firstLook })),
    plan,
  ),
});
