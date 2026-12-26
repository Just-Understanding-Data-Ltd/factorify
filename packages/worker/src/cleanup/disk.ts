/**
 * Looking at the folders of each rule, and removing places of a plan. Each place is looked at again just before it is
 * removed, and goes only when it is still the same folder and nothing has changed that would keep it. It is first moved
 * aside on its own disk, in one step, and then deleted there, so that what is half deleted is never in the way.
 */
import { existsSync, lstatSync, mkdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { isLow, type KeptPlace, type KeptReason, type RuleLook, tallyKept } from "@factorify/cleanup/plan";
import type { Candidate, DiskLook, DiskLooked, DiskRemove, LookRule, Removed } from "./inspect-protocol.ts";
import type { Inventory } from "./open-files.ts";
import { gitView, keptByGit } from "./git.ts";
import { diskOf, KEEP, matchesName, measure, placesUnder, REMOVING, resolveRoot } from "./places.ts";

const ZERO = { count: 0, bytes: 0 } as const;

const markersOf = (rule: LookRule): ReadonlySet<string> => new Set([KEEP, ...rule.keepMarkers]);

/** Whether a place may go by when nothing in it changed: anyway, only while its disk is short of space, or not yet. */
const ageVerdict = (rule: LookRule, newestMs: number, nowMs: number, low: boolean): "goes" | "only_because_low" | "recent" => {
  const unchangedFor = nowMs - newestMs;
  if (unchangedFor >= rule.unchangedMs) return "goes";
  return low && rule.unchangedWhenLowMs !== null && unchangedFor >= rule.unchangedWhenLowMs ? "only_because_low" : "recent";
};

/** Whether a folder holds another rule's root, which keeps it for that rule. */
const holdsOtherRoot = (place: string, otherRoots: ReadonlyArray<string>): boolean => otherRoots.some((root) => root === place || root.startsWith(`${place}${sep}`));

/** What the folders of every rule hold, and which of their places may go, the longest unchanged first. */
export const lookAtDisk = (request: DiskLook, inventory: Inventory): DiskLooked => {
  const disk = diskOf("/");
  if ("problem" in inventory) return { disk, rules: [], candidates: [], kept: [], refused: { code: "open_files_unknown", message: inventory.problem } };
  const { open } = inventory;
  const resolved = request.rules.map((rule) => ({ rule, found: resolveRoot(rule.root, { ownFolders: request.ownFolders, isOwn: rule.isOwn }) }));
  const roots = resolved.flatMap(({ found }) => ("root" in found ? [found.root] : []));
  const kept: Array<KeptPlace> = [];
  const candidates: Array<Candidate> = [];
  const rules: Array<RuleLook> = [];
  for (const { rule, found } of resolved) {
    if ("refused" in found) {
      rules.push({ rule: rule.name, root: rule.root, firstLook: false, refused: found.refused, seen: ZERO, removable: ZERO });
      continue;
    }
    const { root } = found;
    const low = isLow(diskOf(root), request.space);
    const { places, leftovers } = placesUnder(root, rule.unitDepth, rule.names);
    const git = gitView(root, places);
    const otherRoots = roots.filter((other) => other !== root);
    const seen = { count: 0, bytes: 0 };
    const removable = { count: 0, bytes: 0 };
    for (const place of [...leftovers, ...places]) {
      const isLeftover = leftovers.includes(place);
      let measured;
      try {
        measured = measure(place, { open, markers: markersOf(rule), mostEntries: request.entriesPerPlace, deadlineMs: request.deadlineMs });
      } catch {
        kept.push({ reason: "unreadable", bytes: 0, path: place });
        continue;
      }
      seen.count += 1;
      seen.bytes += measured.bytes;
      const verdict = isLeftover ? "goes" : ageVerdict(rule, measured.newestMs, request.nowMs, low);
      const reason: KeptReason | undefined =
        measured.reason ?? (holdsOtherRoot(place, otherRoots) ? "other_rule" : isLeftover ? undefined : keptByGit(git, place)) ?? (verdict === "recent" ? "recent" : undefined);
      if (reason !== undefined) {
        kept.push({ reason, bytes: measured.bytes, path: place });
        continue;
      }
      removable.count += 1;
      removable.bytes += measured.bytes;
      const { bytes, newestMs, dev, ino } = measured;
      candidates.push({ rule: rule.name, path: place, bytes, newestMs, dev, ino, onlyBecauseLow: verdict === "only_because_low", runId: rule.runFolders && !isLeftover ? basename(place) : null });
    }
    rules.push({ rule: rule.name, root, firstLook: false, seen, removable });
  }
  const oldestFirst = candidates.sort((one, other) => one.newestMs - other.newestMs);
  for (const { path, bytes } of oldestFirst.slice(request.mostPlaces)) kept.push({ reason: "over_limit", bytes, path });
  return { disk, rules, candidates: oldestFirst.slice(0, request.mostPlaces), kept: tallyKept(kept) };
};

/** Whether a path is still one of the places of its rule, below its root and reached without a link. */
const isPlaceOf = (rule: LookRule, root: string, path: string): boolean => {
  const parts = relative(root, path).split(sep);
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  const isLeftover = parts[0] === REMOVING && parts.length === 2;
  if (!isLeftover && (parts.length !== rule.unitDepth || !matchesName(parts.at(-1) ?? "", rule.names))) return false;
  for (let at = 1; at < parts.length; at += 1) {
    try {
      if (!lstatSync(join(root, ...parts.slice(0, at))).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
};

/** Removes those places of a plan that may still go, each looked at again first. */
export const removePlaces = (request: DiskRemove, inventory: Inventory): Removed => {
  if ("problem" in inventory) return { removed: ZERO, kept: [], failed: [], freeBytesAfter: diskOf("/")?.freeBytes ?? null, refused: { code: "open_files_unknown", message: inventory.problem } };
  const { open } = inventory;
  const removed = { count: 0, bytes: 0 };
  const kept: Array<KeptPlace> = [];
  const failed: Array<{ readonly path: string; readonly message: string }> = [];
  const batchFolders = new Set<string>();
  for (const [index, place] of request.places.entries()) {
    const keep = (reason: KeptReason, bytes = place.bytes) => kept.push({ reason, bytes, path: place.path });
    if (Date.now() > request.deadlineMs) {
      keep("over_limit");
      continue;
    }
    const rule = request.rules.find(({ name }) => name === place.rule);
    const found = rule && resolveRoot(rule.root, { ownFolders: request.ownFolders, isOwn: rule.isOwn });
    if (!rule || !found || "refused" in found || !isPlaceOf(rule, found.root, place.path)) {
      keep("changed");
      continue;
    }
    const { root } = found;
    if (!existsSync(place.path)) {
      keep("gone", 0);
      continue;
    }
    let measured;
    try {
      measured = measure(place.path, { open, markers: markersOf(rule), mostEntries: request.entriesPerPlace, deadlineMs: request.deadlineMs });
    } catch {
      keep("unreadable");
      continue;
    }
    if (measured.dev !== place.dev || measured.ino !== place.ino || measured.newestMs > place.newestMs) {
      keep("changed", measured.bytes);
      continue;
    }
    if (measured.reason !== undefined) {
      keep(measured.reason, measured.bytes);
      continue;
    }
    const isLeftover = relative(root, place.path).startsWith(`${REMOVING}${sep}`);
    const low = isLow(diskOf(root), request.space);
    const verdict = isLeftover ? "goes" : ageVerdict(rule, measured.newestMs, request.nowMs, low);
    const byGit = isLeftover ? undefined : keptByGit(gitView(root, [place.path]), place.path);
    if (byGit !== undefined || verdict === "recent" || (verdict === "only_because_low" && !place.onlyBecauseLow)) {
      keep(byGit ?? "recent", measured.bytes);
      continue;
    }
    if (place.onlyBecauseLow && !low) {
      keep("not_needed", measured.bytes);
      continue;
    }
    const aside = join(root, REMOVING, request.batch);
    const moved = join(aside, String(index));
    try {
      mkdirSync(aside, { recursive: true, mode: 0o700 });
      batchFolders.add(aside);
      // What an attempt that was cut short moved here is deleted now.
      rmSync(moved, { recursive: true, force: true });
      renameSync(place.path, moved);
    } catch (error) {
      failed.push({ path: place.path, message: error instanceof Error ? error.message : "it could not be moved aside" });
      continue;
    }
    try {
      rmSync(moved, { recursive: true, force: true });
    } catch (error) {
      // It is aside, and the next clean-up deletes what is left of it.
      failed.push({ path: place.path, message: error instanceof Error ? error.message : "it could not be deleted" });
      continue;
    }
    removed.count += 1;
    removed.bytes += measured.bytes;
  }
  for (const aside of batchFolders) {
    for (const folder of [aside, join(aside, "..")]) {
      try {
        rmdirSync(folder);
      } catch {
        // Not empty, which a later clean-up sees to.
      }
    }
  }
  return { removed, kept, failed, freeBytesAfter: diskOf("/")?.freeBytes ?? null };
};
