/**
 * What a workflow of `effect/workflow` says besides what Effect knows of, in Effect's own way: annotations of a Workflow and
 * an Activity, and references that a call is given with `Effect.provideService`. An engine that does not know them ignores them.
 */
import { Context, type Duration, type Schema, SchemaAST } from "effect";
import type { Agent } from "./agent-types";
import { type ParentClosePolicy, type ReviewSurface, ReviewValueSchema } from "./protocol";
import type { Whom } from "./settings";

/**
 * The version of a workflow, 1 by default: `Workflow.make("film", { ... }).annotate(Version, 2)`. Raise it when a change to the
 * steps would confuse runs under way; they keep the version they began with. `annotate` answers with a copy, so call `toLayer`
 * on that one.
 */
export const Version = Context.Reference<number>("@factorify/sdk/Version", { defaultValue: () => 1 });

/** What an activity needs of its worker, such as "gpu", and the agents it asks: `Activity.make({ ... }).annotate(Needs, ["gpu", Writer])`. */
export const Needs = Context.Reference<ReadonlyArray<string | Agent>>("@factorify/sdk/Needs", { defaultValue: () => [] });

/** The `timeout` of `step`, `agent` and `judge`. An Activity that is written out has `Effect.timeout` in its `execute`. */
export const Timeout = Context.Reference<Duration.Input | undefined>("@factorify/sdk/Timeout", { defaultValue: () => undefined });
/** Whom `agent` and `judge` ask, with the settings they give. The worker must have that agent. */
export const Asks = Context.Reference<Whom<Agent> | undefined>("@factorify/sdk/Asks", { defaultValue: () => undefined });

interface RunAs {
  /** The factory whose run a child is. By default the one whose id is the workflow's name, or else the only one that carries out that workflow. */
  readonly factoryId?: string;
  /** An arm of that factory. Its bandit chooses one by default. */
  readonly armId?: string;
  /** The workflow's `idempotencyKey` by default. */
  readonly title?: string;
  /** What the child does when this run ends first: "request_cancel", unless the control plane's settings say otherwise. */
  readonly parentClosePolicy?: ParentClosePolicy;
  /** The workspace of the child. That of this run by default. */
  readonly workspaceId?: string;
}
/**
 * How another workflow's `execute` becomes a child run. An annotation of that workflow says it of all its runs, and
 * `Clip.execute({ scene: 1 }).pipe(Effect.provideService(RunAs, { title: "Opening" }))` of one.
 */
export const RunAs = Context.Reference<RunAs>("@factorify/sdk/RunAs", { defaultValue: () => ({}) });

interface ForReview {
  /** What the reviewer is asked to look at. */
  readonly show?: Schema.Json;
  /** The step that a run which is sent back goes to, unless the reviewer names another. */
  readonly rewindTo?: string;
  /** The review page to show it on: `review/<page>.ts` of a vertical. The factory's own by default. */
  readonly page?: string;
  /**
   * A surface of this review's own, in place of the run's media: `{ html, css }` written out, or `{ file }`, an `.html`
   * file the run published. It is drawn in a frame that reaches neither the workbench nor the network, and needs no page
   * built into the workbench. `review/bridge.ts` says how it talks to the review.
   */
  readonly surface?: ReviewSurface;
}
/**
 * What a reviewer is given: `DurableDeferred.await(Approval).pipe(Effect.provideService(ForReview, { show: draft, rewindTo: "draft" }))`,
 * or with a surface of its own `{ show: scenes, surface: { html: "<ol id=scenes></ol><script>...</script>", css: "li { animation: rise 0.4s }" } }`.
 */
export const ForReview = Context.Reference<ForReview>("@factorify/sdk/ForReview", { defaultValue: () => ({}) });

/** The annotation of a schema whose values the factory acts on. */
export const STANDS_FOR = "@factorify/sdk/stands-for";
const readStandsFor = SchemaAST.resolveAt<Schema.Json>(STANDS_FOR);
/** Whether values of this schema are what a reviewer decides, or a judge's verdict on the work. */
export const standsFor = (schema: Schema.Constraint | undefined): Schema.Json | undefined => schema && readStandsFor(schema.ast);

/**
 * What a reviewer decides. A deferred whose success it is waits for a person, or for the factory's rule, where any other one
 * waits for a signal: `DurableDeferred.make("approve", { success: Reviewed })`. With the note, the tags and the page's own
 * fields (`data`) come the pictures and films the reviewer attached (`attachments`).
 */
export const Reviewed = ReviewValueSchema.annotate({ [STANDS_FOR]: "review" });
