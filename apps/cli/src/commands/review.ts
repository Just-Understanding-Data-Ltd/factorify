/** `factorify review`, and the decisions that answer it: `approve`, `reject` and `send-back`. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted, duration, listed, quoted, scoredText, type WaitingReview } from "@factorify/application/control-plane/schemas";
import { Clock, Effect } from "effect";
import { type Command, misuse, printed, refuse } from "./command";
import { doing, findRun, isOver, nameOf } from "./runs";

const oneReview = ({ runId, title, factoryId, workspaceId, review, since, score, passMark, blockers, steps, goesBackTo }: WaitingReview, now: number): string => {
  const scored = score === null ? "Nothing scored it." : scoredText(score, passMark, blockers);
  const back = goesBackTo === null ? "" : ` Without --to it goes back to ${goesBackTo}.`;
  const where = workspaceId === undefined || workspaceId === null ? factoryId : `${factoryId}, workspace ${workspaceId}`;
  return [
    `${runId}  "${title}"  (${where})`,
    `  Has waited ${duration(now - Date.parse(since))} for "${review}". ${scored}`,
    steps.length === 0 ? "  There is no step to send it back to." : `  May go back to ${listed(steps)}.${back}`,
  ].join("\n");
};

export const review: Command = {
  usage: [
    "Usage: factorify review [--factory <id>] [--workspace <id>] [--json]",
    "",
    "Lists what waits for a person, the longest first. With --workspace, only the runs of that workspace.",
  ],
  takes: { words: [0, 0], values: ["factory", "workspace"], switches: ["json"] },
  run: Effect.fnUntraced(function* ({ values, switches }, { plane }) {
    const [factoryId, workspaceId] = [values.get("factory"), values.get("workspace")];
    const { text, value } = yield* plane.ask(cp.runs.listWaitingReviews, { ...(factoryId === undefined ? {} : { factoryId }), ...(workspaceId === undefined ? {} : { workspaceId }) });
    if (switches.has("json")) return printed(text);
    const { reviews } = value;
    const of = [factoryId === undefined ? [] : [` of "${factoryId}"`], workspaceId === undefined ? [] : [` in workspace "${workspaceId}"`]].flat().join("");
    if (reviews.length === 0) return printed(`Nothing${of} waits for a person.`);
    const now = yield* Clock.currentTimeMillis;
    const waits = `${counted(reviews.length, "run")} ${reviews.length === 1 ? "waits" : "wait"}`;
    const how = 'To decide: pnpm factorify approve <run>, reject <run>, or send-back <run> --note "what to change"';
    return printed([...reviews.map((each) => `${oneReview(each, now)}\n`), `${waits}. ${how}.`].join("\n"));
  }),
};

const GOES_ON = "It goes on when a worker takes it.";

/** The review that a decision is about, of those that a run waits for. */
const chosen = (reviews: ReadonlyArray<WaitingReview>, name: string | undefined) => {
  const names = quoted(reviews.map((each) => each.review));
  const found = name === undefined ? reviews : reviews.filter((each) => each.review === name);
  const [one, ...others] = found;
  if (one === undefined) return Effect.fail(refuse(`It does not wait for "${name}", but for ${names}.`));
  return others.length > 0 ? Effect.fail(refuse(`It waits for several decisions: ${names}. Say which one with --review.`)) : Effect.succeed(one);
};

const decision = (verb: "approve" | "reject" | "send-back", does: string, more: ReadonlyArray<string> = []): Command => ({
  usage: [
    `Usage: factorify ${verb} <run> ${verb === "send-back" ? "--note <what to change> [--to <step>]" : "[--note <why>]"} [--review <name>] [--json]`,
    "",
    does,
    "",
    "  <run>            A run's id, or the beginning of one",
    ...more,
    "  --review <name>  Which decision is meant, when the run waits for several",
  ],
  takes: { words: [1, 1], values: ["note", "review", ...(verb === "send-back" ? ["to"] : [])], switches: ["json"] },
  run: Effect.fnUntraced(function* ({ words: [typed = ""], values, switches }, { plane }) {
    const note = values.get("note");
    const to = values.get("to");
    if (verb === "send-back" && note === undefined) return yield* misuse("Say what to change with --note: the step it goes back to is told.");
    const { value } = yield* findRun(plane, typed);
    const { run, findings } = value;
    const waiting = yield* plane.ask(cp.runs.listWaitingReviews, { factoryId: run.factoryId });
    const reviews = waiting.value.reviews.filter(({ runId }) => runId === run.id);
    if (reviews.length === 0) {
      const does = [...(isOver(run) ? [] : [doing(run)]), ...findings.map((finding) => finding.text)].join(" ");
      return yield* refuse(`${nameOf(run)} does not wait for a person. ${does}`);
    }
    const { approvalId, steps, goesBackTo } = yield* chosen(reviews, values.get("review"));
    const target = to ?? goesBackTo;
    if (verb === "send-back") {
      if (steps.length === 0) return yield* refuse("There is no step to send it back to. Approve or reject it.");
      if (target === null) return yield* refuse(`Name the step it goes back to with --to: ${steps.join(", ")}.`);
      if (to !== undefined && !steps.includes(to)) return yield* refuse(`It cannot go back to "${to}". It may go back to: ${steps.join(", ")}.`);
    }
    const { text } = yield* plane.ask(cp.approvals.resolveApproval, {
      approvalId,
      decision: verb === "approve" ? "approved" : verb === "reject" ? "rejected" : "rewind",
      reviewer: "operator",
      ...(note === undefined ? {} : { note }),
      ...(to === undefined ? {} : { rewindToStage: to }),
    });
    if (switches.has("json")) return printed(text);
    const name = nameOf(run);
    if (verb === "reject") return printed(`Rejected ${name}. It is over.`);
    return printed(verb === "approve" ? `Approved ${name}. ${GOES_ON}` : `Sent ${name} back to "${target}". ${GOES_ON}`);
  }),
});

export const approve = decision("approve", "Approves a run that waits for a person. It goes on from there.");
export const reject = decision("reject", "Rejects a run that waits for a person. That ends it.");
export const sendBack = decision("send-back", "Sends a run that waits for a person back to a step, with what to change.", [
  "  --note <text>    What to change. The step is told",
  "  --to <step>      Where it goes back to. Default: where its workflow says, or the step before the review",
]);
