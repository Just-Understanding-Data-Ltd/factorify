/** What the work of a factory cost: which runs are asked for, and how the answer is put together. The rules are in the spend domain. */
import { DateTime, Effect, Option } from "effect";
import { billedOfFactory, readEconomics } from "@domains/factory-runs";
import { tellCosts, tellEconomics, type Totals, TotalsSum } from "@domains/spend";
import { attempt } from "@factorify/runtime";
import { moveDay } from "../../platform/calendar";
import { namedWorkspace } from "../../platform/contract";
import { refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

export const getEconomics = useCase({
  ...contract.getEconomics,
  deps: ["db", "factoryDefinitions", "arms"],
  run: ({ db: { orm }, factoryDefinitions, arms }, { factoryId, armId, from, to, timeZone = "UTC", workspaceId }) =>
    Effect.gen(function* () {
      const factory = yield* factoryDefinitions.find(factoryId);
      if (!factory) return yield* refuse("not_found", `There is no factory "${factoryId}"`);
      const zone = Option.getOrUndefined(DateTime.zoneMakeNamed(timeZone));
      if (zone === undefined) return yield* refuse("bad_request", `No time zone is called "${timeZone}". Give one such as Europe/London.`);
      if (from !== undefined && to !== undefined && to < from) return yield* refuse("bad_request", "The range ends before it begins.");
      const known = yield* arms.list(factoryId);
      const arm = known.find(({ id, slug }) => id === armId || slug === armId);
      // The runs of a factory without arms have this one.
      if (armId !== undefined && armId !== "default" && !arm) return yield* refuse("not_found", `Factory "${factoryId}" has no arm "${armId}"`);

      const beginningOf = (day: string) => DateTime.formatIso(DateTime.makeZonedUnsafe(day, { timeZone: zone, adjustForTimeZone: true }));
      const asked = {
        factoryId,
        armRefs: arm ? [arm.id, arm.slug] : armId === undefined ? undefined : [armId],
        from: from === undefined ? undefined : beginningOf(from),
        until: to === undefined ? undefined : beginningOf(moveDay(to, { days: 1 })),
        workspaceId: namedWorkspace(workspaceId),
      };
      const { own, byArm } = yield* readEconomics(orm, asked);
      const ofArms = new Map<string, Totals>();
      for (const [ref, totals] of byArm) {
        const id = known.find((each) => each.id === ref || each.slug === ref)?.id ?? ref;
        ofArms.set(id, TotalsSum.combine(ofArms.get(id) ?? TotalsSum.initialValue, totals));
      }
      const { unit_name: unit } = factory;
      const hasUnit = unit !== null;
      return {
        factoryId,
        unit,
        ...tellEconomics(TotalsSum.combineAll(ofArms.values()), hasUnit),
        arms: [...ofArms]
          .sort(([a, { runs: ofA }], [b, { runs: ofB }]) => ofB.good - ofA.good || a.localeCompare(b))
          .map(([id, totals]) => ({ armId: id, ...tellEconomics(totals, hasUnit) })),
        own: tellCosts(own),
        spentMillicents: yield* attempt("get", () => billedOfFactory(orm, asked)),
      };
    }),
});

export const economicsUseCases = [getEconomics] as const;
