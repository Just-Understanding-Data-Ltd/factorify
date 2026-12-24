/** Whether the runs of one factory wait for a person, and what becomes of those that wait already. */
import { counted } from "@factorify/application/control-plane/schemas";
import { Option, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ChooseApprovalCommand, FactoryApprovalSchema, LetGoOnCommand } from "@wb/features/review/queries";
import { SettingsRow } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { Segmented } from "@wb/components/ui/toggle-group";
import { Busy, NullableString, untilAnswered } from "@wb/lib/field-schemas";
import { answeredBy } from "@wb/lib/results";
import { navigatePush, WorkbenchRoute } from "@wb/lib/routes";

const { byCode: RuleSchema, mode: ModeSchema } = FactoryApprovalSchema.fields;
type Rule = typeof RuleSchema.Type;

const MODES: Readonly<Record<Rule["mode"], { readonly label: string; readonly told: string }>> = {
  review_after: { label: "Never", told: "Its runs wait for nobody" },
  auto_approve: { label: "Below a score", told: "Its runs wait when they score too low" },
  needs_human_approve: { label: "Always", told: "Its runs wait for you" },
};
const OPTIONS = (["review_after", "auto_approve", "needs_human_approve"] as const).map((value) => ({ value, label: MODES[value].label }));

const Message = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
  TypedScore: { value: Schema.String },
  /** Done with the score: the field was left, or Enter pressed. */
  GaveScore: { value: Schema.String },
  WentBack: {},
  /** The choice is kept, and what this page shows has been read again. */
  Chose: { mode: ModeSchema, minScore: Schema.NullOr(Schema.Finite) },
  NotChosen: { why: Schema.String },
  LetGo: {},
  WentOn: { wentOn: Schema.Finite, waiting: Schema.Finite },
  NotLetGo: { why: Schema.String },
  OpenedReviews: {},
});

/** What a person is told once the runs that waited were let go. */
export const wentOnToast = ({ waiting, wentOn }: { readonly waiting: number; readonly wentOn: number }) => {
  const still = `${counted(waiting, "run still waits", "runs still wait")} for you.`;
  return wentOn === 0
    ? toast.info({ id: "approval-went-on", title: "None of them can go on", description: still })
    : toast.success({ id: "approval-went-on", title: `${counted(wentOn, "run")} went on`, description: waiting > 0 ? still : "Their results will be on the Review page, under Finished." });
};
export const notLetGoToast = (why: string) => toast.error({ id: "approval-went-on", title: "The runs could not go on", description: why });

/** A score as it is typed: nothing for the rubric's pass mark, or a number from 0 to 100. */
const scoreIn = Schema.decodeUnknownOption(Schema.FiniteFromString.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))));
const readScore = (typed: string): { readonly minScore: number | null } | undefined =>
  typed.trim() === "" ? { minScore: null } : Option.getOrUndefined(Option.map(scoreIn(typed.trim()), (minScore) => ({ minScore })));

/** The last of its runs that waited went on, and with it the button that somebody pressed for that. */
export const FactoryApprovalEvents = UiSchema.TaggedEnum({ NoneWaits: {} });

export const FactoryApproval = Html.component({
  name: "FactoryApproval",
  props: Schema.Struct({
    factoryId: Schema.String,
    name: Schema.String,
    approval: FactoryApprovalSchema,
    /** The score from which its rubric passes work; null when no rubric is known. */
    passMark: Schema.NullOr(Schema.Finite),
    /** How many of its runs wait for a person now. */
    waiting: Schema.Finite,
  }),
  model: Schema.Struct({
    /** What was picked last, until the control plane has it. */
    picked: untilAnswered(Schema.NullOr(ModeSchema), null),
    /** The score as it is typed; null while nobody types one. */
    score: NullableString,
    /** The score that was given is no score. */
    wrong: Schema.Boolean,
    lettingGo: Busy,
  }),
  message: Message,
  events: FactoryApprovalEvents,
}).make({
  init: () => ({ picked: null, score: null, wrong: false, lettingGo: false }),
  update: ($, message) => {
    const { approval, factoryId, name } = $.props;
    const said = { id: `approval-${factoryId}` };
    const choose = (rule: Rule | null) =>
      ChooseApprovalCommand.make({ factoryId, rule }).pipe(
        Command.afterRefetch("5 seconds"),
        answeredBy((why) => Message.NotChosen({ why }))(({ approval: { minScore, mode } }) => Message.Chose({ mode, minScore })),
      );
    const pick = (rule: Rule) => $.evolve({ picked: rule.mode }).run(choose(rule));

    return Message.match(message, {
      Picked: ({ value }) => {
        const mode = ModeSchema.literals.find((one) => one === value);
        if (mode === undefined || mode === ($.model.picked ?? approval.mode)) return $.model;
        return pick({ mode, minScore: mode === approval.byCode.mode ? approval.byCode.minScore : null });
      },
      TypedScore: ({ value }) => $.evolve({ score: value, wrong: false }),
      GaveScore: ({ value }) => {
        const given = readScore(value);
        if (given === undefined) return $.evolve({ score: value, wrong: true });
        return given.minScore === approval.minScore && $.model.picked === null ? $.evolve({ score: null, wrong: false }) : pick({ mode: "auto_approve", ...given });
      },
      WentBack: () => $.evolve({ picked: approval.byCode.mode }).run(choose(null)),
      Chose: ({ minScore, mode }) => {
        const { score } = $.model;
        // Another score may have been typed since.
        const isSaved = score === null || mode !== "auto_approve" || readScore(score)?.minScore === minScore;
        return $.send(ToastProvider, toast.success({ ...said, title: MODES[mode].told, description: name })).evolve({ picked: null, score: isSaved ? null : score });
      },
      NotChosen: ({ why }) => $.send(ToastProvider, toast.error({ ...said, title: "That was not saved", description: why })).evolve({ picked: null }),
      LetGo: () =>
        $.evolve({ lettingGo: true }).run(
          LetGoOnCommand.make({ factoryIds: [factoryId] }).pipe(Command.afterRefetch("5 seconds"), answeredBy((why) => Message.NotLetGo({ why }))((answer) => Message.WentOn(answer))),
        ),
      WentOn: (answer) => {
        const told = $.send(ToastProvider, wentOnToast(answer)).evolve({ lettingGo: false });
        return answer.waiting === 0 ? told.emit(FactoryApprovalEvents.NoneWaits()) : told;
      },
      NotLetGo: ({ why }) => $.send(ToastProvider, notLetGoToast(why)).evolve({ lettingGo: false }),
      OpenedReviews: () => $.run(navigatePush(WorkbenchRoute.Annotate({ search: { factory: factoryId, queue: "waiting" } }))),
    });
  },
  view: (h, model) => {
    const { approval, name, passMark, waiting } = h.props;
    const mode = model.picked ?? approval.mode;
    const { byCode } = approval;
    const score = byCode.minScore ?? passMark;
    const codeSays = `${MODES[byCode.mode].label.toLowerCase()}${byCode.mode === "auto_approve" && score !== null ? ` of ${score}` : ""}`;

    return SettingsRow(
      h,
      {
        title: name,
        text: approval.isChosen && [`The factory's code says ${codeSays}. `, h.button.attr("type", "button").class("text-foreground underline-offset-4 hover:underline").on("click", Message.WentBack()).children("Go back to that")],
        control: Segmented(h, { label: `When runs of ${name} wait for you`, value: mode, options: OPTIONS, onPick: ({ value }) => Message.Picked({ value }) }),
      },
      mode === "auto_approve" &&
        h.div.class("flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground").children(
          h.label.class("flex items-center gap-2").children(
            "Work goes on by itself from a score of",
            Input(h, { class: "h-7 w-16 text-right tabular-nums md:text-xs", props: { value: model.score ?? `${approval.minScore ?? ""}` }, onUpdate: ({ value }) => Message.TypedScore({ value }) })
              .attrs({ inputmode: "decimal", placeholder: passMark === null ? "" : `${passMark}`, "aria-invalid": `${model.wrong}` })
              .on("change", ({ value }) => Message.GaveScore({ value })),
          ),
          model.wrong
            ? h.span.attr("role", "alert").class("text-rose-400").children("A number from 0 to 100")
            : approval.minScore === null && model.score === null && h.span.children("The pass mark of its rubric"),
        ),
      waiting > 0 &&
        h.div.class("flex flex-wrap items-center gap-2 text-xs").children(
          h.span.class("mr-1 text-amber-300").children(`${counted(waiting, "run waits", "runs wait")} for you`),
          Button(h, { variant: "outline", size: "xs" }).on("click", Message.OpenedReviews()).children("Review them"),
          mode !== "needs_human_approve" &&
            Button(h, { variant: "outline", size: "xs", props: { disabled: model.lettingGo, focusableWhenDisabled: true }, onPress: Message.LetGo() })
              .children(mode === "review_after" ? "Let them go on" : "Let those that score enough go on"),
        ),
    );
  },
});
