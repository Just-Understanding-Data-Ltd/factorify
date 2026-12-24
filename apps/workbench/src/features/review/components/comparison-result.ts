/** What two results that were compared turned out to be, and what becomes of each. */
import { type ComparedRun, type ComparisonOutcome, ComparisonOutcomeSchema, type Side, SideSchema } from "@factorify/sdk/protocol";
import { Value } from "@factorify/sdk/review";
import { Schema } from "effect";
import { Command, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { Busy } from "@wb/lib/field-schemas";
import { fmtDateTime, fmtNumber, fmtUsd } from "@wb/lib/format";
import { DecideComparedCommand } from "@wb/features/review/queries";
import { answeredBy } from "@wb/lib/results";
import { openRun } from "@wb/lib/routes";
import { sentence } from "@wb/lib/utils";

const FateSchema = Schema.Literals(["good", "bad", "later"]);
type Fate = typeof FateSchema.Type;

const Message = UiSchema.TaggedEnum({
  PickedFate: { side: SideSchema, fate: FateSchema },
  OpenedRun: { runId: Schema.String },
  Confirmed: {},
  /** The decisions are in, and what this page shows has been read again. */
  Decided: {},
  NotDecided: { why: Schema.String },
});
const ends = answeredBy((why) => Message.NotDecided({ why }));
const FATES: Readonly<Record<Fate, string>> = { good: "Approve", bad: "Reject", later: "Later" };

export const ComparisonResultEvents = UiSchema.TaggedEnum({ Done: {} });

/** Whether a run is still to be judged as what was compared: at the review it waits for, or once it has ended. */
const isUndecided = ({ approvalId, ended, verdict, wentOn }: ComparedRun): boolean => !wentOn && (approvalId !== null || (ended && verdict === null));

/** Whether it has made something since that nobody has approved or rejected. */
const isLeftOpen = ({ verdict, wentOn }: ComparedRun): boolean => wentOn && verdict !== "good" && verdict !== "bad";

/** The runs that something is decided about, and what the button says of each. */
const decisionsIn = (outcome: ComparisonOutcome, fates: Readonly<Record<Side, Fate>>) =>
  SideSchema.literals.flatMap((side) => {
    const run = outcome[side];
    const verdict = fates[side];
    if (!isUndecided(run) || verdict === "later") return [];
    return [{ run, verdict, says: `${FATES[verdict].toLowerCase()} ${side.toUpperCase()}` }];
  });

/** The better one is kept and the other is not, unless more of the title are still to be judged: then the better one is compared with those. */
const fateOf = (side: Side, { better, toJudge }: ComparisonOutcome): Fate => (better === "same" ? "later" : better !== side ? "bad" : toJudge > 0 ? "later" : "good");

export const ComparisonResult = Html.component({
  name: "ComparisonResult",
  props: Schema.Struct({
    factoryId: Schema.String,
    /** The next run is shown after a decision. */
    autoAdvance: Schema.Boolean,
    outcome: ComparisonOutcomeSchema,
  }),
  model: Schema.Struct({ a: FateSchema, b: FateSchema, sending: Busy }),
  message: Message,
  events: ComparisonResultEvents,
}).make({
  init: ({ props: { outcome } }) => ({ a: fateOf("a", outcome), b: fateOf("b", outcome), sending: false }),
  update: {
    PickedFate: ($, { side, fate }) => $.evolve(side === "a" ? { a: fate } : { b: fate }),
    OpenedRun: ($, { runId }) => $.run(openRun(runId)),
    Confirmed: ($) => {
      const { factoryId, outcome } = $.props;
      const decisions = decisionsIn(outcome, $.model);
      if ($.model.sending) return $.model;
      if (decisions.length === 0) return $.emit(ComparisonResultEvents.Done());
      return $.evolve({ sending: true }).run(
        DecideComparedCommand.make({ decisions: decisions.map(({ run: { id: runId, approvalId }, verdict }) => ({ runId, factoryId, approvalId, verdict })) }).pipe(
          Command.afterRefetch("5 seconds"),
          ends(() => Message.Decided()),
        ),
      );
    },
    Decided: ($) => {
      const told = $.evolve({ sending: false }).send(ToastProvider, toast.success({ id: "review-compared", title: "Saved" }));
      return $.props.autoAdvance ? told.emit(ComparisonResultEvents.Done()) : told;
    },
    NotDecided: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "Not everything was saved", description: why })).evolve({ sending: false }),
  },
  view: (h, model) => {
    const { outcome } = h.props;
    const { better, differences, reviewer, toJudge } = outcome;
    const facts: ReadonlyArray<readonly [string, (run: ComparedRun) => string]> = [
      ["Settings", ({ armId }) => armId],
      ["Version", ({ version }) => version ?? "-"],
      ["Score", ({ score }) => (score === null ? "-" : `${fmtNumber(score)}/100`)],
      ["Cost", ({ costMillicents }) => fmtUsd(costMillicents)],
      ["Made", ({ createdAt }) => fmtDateTime(createdAt)],
    ];
    const row = (name: string, cell: (side: Side) => View.Input<typeof Message.Type>) =>
      h.tr.key(name).class("border-t border-border/60 align-top").children(
        h.th.attr("scope", "row").class("py-1.5 pr-3 text-left font-normal text-muted-foreground").children(name),
        SideSchema.literals.map((side) => h.td.key(side).class("py-1.5 pr-3").children(cell(side))),
      );
    const undecided = SideSchema.literals.filter((side) => isUndecided(outcome[side]));
    const decided = decisionsIn(outcome, model);

    return Card(h).children(
      CardHeader(h).children(CardTitle(h).children(better === "same" ? "No difference" : `${better.toUpperCase()} is better`), h.p.class("text-xs text-muted-foreground").children(`Said by ${reviewer}, ${fmtDateTime(outcome.answeredAt)}`)),
      CardContent(h, { class: "space-y-4 text-xs" }).children(
        h.div.class("overflow-x-auto").children(
          h.table.class("w-full").children(
            h.thead.children(
              h.tr.children(
                h.td(),
                SideSchema.literals.map((side) => h.th.key(side).attr("scope", "col").class("pb-1.5 pr-3 text-left text-sm font-semibold").children(side.toUpperCase(), better === side && " (better)")),
              ),
            ),
            h.tbody.children(
              facts.map(([name, of]) => row(name, (side) => of(outcome[side]))),
              differences.map((difference) => row(difference.name, (side) => Value(h, difference[side]))),
              row("Run", (side) => Button(h, { variant: "outline", size: "xs" }).on("click", Message.OpenedRun({ runId: outcome[side].id })).children(`Open ${side.toUpperCase()}`)),
            ),
          ),
        ),
        undecided.length > 0 &&
          h.div.class("grid gap-3 sm:grid-cols-2").children(
            undecided.map((side) =>
              h.div.key(side).class("space-y-1").attrs({ role: "group", "aria-label": `What becomes of ${side.toUpperCase()}` }).children(
                h.p.class("text-muted-foreground").children(`What becomes of ${side.toUpperCase()}`),
                h.div.class("flex gap-1.5 *:min-h-10 *:flex-1").children(
                  FateSchema.literals.map((fate) =>
                    Button(h, { variant: model[side] === fate ? "default" : "outline", size: "sm", props: { disabled: model.sending } })
                      .key(fate)
                      .attr("aria-pressed", `${model[side] === fate}`)
                      .on("click", Message.PickedFate({ side, fate }))
                      .children(FATES[fate]),
                  ),
                ),
              ),
            ),
          ),
        SideSchema.literals.filter((side) => isLeftOpen(outcome[side])).map((side) =>
          h.p.key(side).class("text-muted-foreground").children(`${side.toUpperCase()} may be another piece of work by now, as it has gone on since the two were compared. Open it to judge it by itself.`),
        ),
        toJudge > 0 && h.p.class("text-muted-foreground").children(`${toJudge} more of this title ${toJudge === 1 ? "is" : "are"} still to be judged, so the better one can wait to be compared with ${toJudge === 1 ? "it" : "them"}.`),
        Button(h, { size: "lg", class: "w-full", props: { disabled: model.sending } })
          .on("click", Message.Confirmed())
          .children(decided.length === 0 ? "Go on" : sentence(decided.map(({ says }) => says).join(" and "))),
      ),
    );
  },
});
