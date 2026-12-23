/**
 * How a factory's work is reviewed: one result at a time or two compared blind, the tags on offer, and whether
 * films play and the next run comes up by themselves. The factory's vertical supplies the settings, a person may
 * change them in the workbench, and Reset goes back to the vertical's.
 */
import { eq } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction } from "@factorify/runtime";
import { DEFAULT_REVIEW_SETTINGS, type ReviewSettings, ReviewSettingsSchema } from "@factorify/sdk/protocol";
import { reviewSettings } from "./schema";

const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewSettingsSchema));

/** What was stored, or the defaults when there is nothing or it no longer decodes. */
const readStored = (json: string | null | undefined): ReviewSettings => Option.getOrElse(decodeStored(json), () => DEFAULT_REVIEW_SETTINGS);

/** The live settings once the vertical supplies others: what a person changed stays, and the rest follows the vertical. */
const followed = (live: ReviewSettings, before: ReviewSettings, now: ReviewSettings): ReviewSettings => {
  const pick = <A>(of: (settings: ReviewSettings) => A): A => (JSON.stringify(of(live)) === JSON.stringify(of(before)) ? of(now) : of(live));
  return {
    mode: pick(({ mode }) => mode),
    quickTags: pick(({ quickTags }) => quickTags),
    autoPlay: pick(({ autoPlay }) => autoPlay),
    autoAdvance: pick(({ autoAdvance }) => autoAdvance),
  };
};

/**
 * Store the settings a factory's vertical supplies. Each is the live one until a person changes it, and what
 * they changed is kept. Joins the caller's transaction.
 */
export const applyVerticalReviewSettings = (
  db: ControlPlaneSqlite,
  { factoryId, settings, at }: { readonly factoryId: string; readonly settings: Partial<ReviewSettings> | undefined; readonly at: string },
): void => {
  const supplied = { ...DEFAULT_REVIEW_SETTINGS, ...settings };
  const stored = db.select().from(reviewSettings).where(eq(reviewSettings.factory_id, factoryId)).get();
  const live = stored ? followed(readStored(stored.config_json), readStored(stored.plugin_config_json), supplied) : supplied;
  const row = { config_json: JSON.stringify(live), plugin_config_json: JSON.stringify(supplied), updated_at: at };
  db.insert(reviewSettings).values({ factory_id: factoryId, ...row }).onConflictDoUpdate({ target: reviewSettings.factory_id, set: row }).run();
};

/** The review settings service on the control-plane database. */
export const makeReviewSettings = (db: ControlPlaneSqlite) => ({
  get: (factoryId: string): Effect.Effect<ReviewSettings, ControlPlaneError> =>
    attempt("get", () => readStored(db.select().from(reviewSettings).where(eq(reviewSettings.factory_id, factoryId)).get()?.config_json)),

  /** Save a person's settings as the live ones. The vertical's stay, for Reset. */
  save: (factoryId: string, settings: ReviewSettings): Effect.Effect<void, ControlPlaneError> =>
    attempt("run", () => {
      const live = { config_json: JSON.stringify(settings), updated_at: new Date().toISOString() };
      db.insert(reviewSettings)
        .values({ factory_id: factoryId, ...live })
        .onConflictDoUpdate({ target: reviewSettings.factory_id, set: live })
        .run();
    }),

  /** Go back to what the factory's vertical supplied, or to the defaults when it supplied nothing. */
  reset: (factoryId: string): Effect.Effect<ReviewSettings, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      const supplied = tx.select().from(reviewSettings).where(eq(reviewSettings.factory_id, factoryId)).get()?.plugin_config_json;
      if (supplied) {
        tx.update(reviewSettings)
          .set({ config_json: supplied, updated_at: new Date().toISOString() })
          .where(eq(reviewSettings.factory_id, factoryId))
          .run();
      } else {
        tx.delete(reviewSettings).where(eq(reviewSettings.factory_id, factoryId)).run();
      }
      return readStored(supplied);
    }),
});

export type ReviewSettingsStore = ReturnType<typeof makeReviewSettings>;
