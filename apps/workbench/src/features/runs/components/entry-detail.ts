import { artifactUrl, isTerminalRunStatus, listed } from "@factorify/application/control-plane/schemas";
import { isNote, type ReviewFile, type RunEntry } from "@factorify/sdk/protocol";
import { Value } from "@factorify/sdk/review";
import type { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { ProviderLogo } from "@wb/components/shared/provider-logo";
import { JsonViewer } from "@wb/features/runs/components/json-viewer";
import { ReviewItButton } from "@wb/features/runs/components/waiting-review";
import { artifactsIn } from "@wb/features/runs/run-waiting";
import { Button } from "@wb/components/ui/button";
import { Textarea } from "@wb/components/ui/textarea";
import { choiceDetails } from "@wb/lib/arm-agents";
import { canRewindTo, criteriaOf, doneAgainWith, entryDurationMs, entryKey, entryKindLabel, outcomeText } from "@wb/lib/run-entries";
import { fmtBytes, fmtDateTime, fmtDuration, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, CheckIcon, FileIcon, GitBranchIcon, RotateCcwIcon, XIcon } from "@wb/lib/icons";

/** The name a file was stored under: the end of its storage URI. */
const storedFilename = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);

/** The files that a review shows, as links to them. */
const shownFiles = (runId: string, show: Schema.Json): ReadonlyArray<ReviewFile> =>
  artifactsIn(show).map(({ uri, mimeType, bytes }) => {
    const name = storedFilename(uri);
    return { name, url: artifactUrl(runId, name), mimeType, bytes, step: null, width: null, height: null, seconds: null };
  });

/** What can be done with an entry. */
export interface EntryActions<Msg> {
  readonly runStatus: string;
  /** The key of the entry that the run is being sent back to. */
  readonly goingBackTo: string | null;
  /** What a person typed for the entry to do differently, before they go back to it. */
  readonly noteOf: (entry: RunEntry) => string;
  readonly onNote: (entry: RunEntry, value: string) => Msg;
  readonly onRewind: (entry: RunEntry) => Msg;
  readonly onOpenRun: (runId: string) => Msg;
  /** To where a review that waits is answered. */
  readonly onReview: (entry: RunEntry) => Msg;
  /** The agent session of an entry, when it had one. */
  readonly sessionOf: (name: string) => string | null;
  readonly onOpenAgent: (name: string, sessionId: string) => Msg;
}

/** How many entries the hint names. */
const NAMED = 8;

const rewindHint = (entries: ReadonlyArray<RunEntry>, entry: RunEntry, runStatus: string): string => {
  const others = doneAgainWith(entries, entry, runStatus).flatMap(({ name }) => (isNote(name) ? [] : [name]));
  return others.length === 0 ? "Does this entry again." : `Does this entry again, and ${listed(others, NAMED)}.`;
};

/** Everything the journal holds on one entry, and what can be done with it. */
export const EntryDetail = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runId: string;
    readonly entries: ReadonlyArray<RunEntry>;
    readonly entry: RunEntry;
    readonly actions: EntryActions<Msg>;
  },
) => {
  const { entry, actions } = opts;
  const { artifact, childRunId, outcome } = entry;
  const output = outcomeText(entry);
  const sessionId = actions.sessionOf(entry.name);
  const criteria = criteriaOf(entry);

  const facts: ReadonlyArray<readonly [label: string, value: string | null]> = [
    ["Kind", entryKindLabel(entry.kind)],
    ["Started", fmtDateTime(entry.startedAt)],
    ["Finished", entry.finishedAt === null ? null : fmtDateTime(entry.finishedAt)],
    ["Goes on", entry.wakeAt === null ? null : fmtDateTime(entry.wakeAt)],
    ["Took", entryDurationMs(entry) === null ? null : fmtDuration(entryDurationMs(entry))],
    ["Cost", entry.costMillicents === null ? null : fmtUsd(entry.costMillicents)],
    ["Score", entry.score === null ? null : String(entry.score)],
    ["Blockers", entry.blockers === null ? null : String(entry.blockers)],
    ["Attempt", String(entry.attempt)],
    ["Worker", entry.workerId],
  ];

  return h.div.class("space-y-4").children(
    h.dl.class("flex flex-wrap gap-x-8 gap-y-3 text-xs").children(
      facts.flatMap(([label, value]) =>
        value === null
          ? []
          : [
              h.div.key(label).class("min-w-0 space-y-0.5").children(
                h.dt.class("text-muted-foreground").children(label),
                h.dd.class("break-words tabular-nums").children(value),
              ),
            ],
      ),
    ),

    criteria.length > 0
      ? h.ul.attr("aria-label", "Criteria").class("space-y-1.5 text-xs").children(
          criteria.map(({ id, score, passed, evidence }) =>
            h.li.key(id).attr("data-criterion", id).class("flex items-baseline gap-2").children(
              h.span.class(`inline-flex shrink-0 items-center gap-1 tabular-nums ${passed ? "text-emerald-300" : "text-rose-300"}`).children(
                Icon(h, passed ? CheckIcon : XIcon, { class: "size-3.5 self-center" }),
                `${passed ? "Passed" : "Failed"} ${score}`,
              ),
              h.span.class("shrink-0 font-medium").children(id),
              h.span.class("min-w-0 break-words text-muted-foreground").children(evidence),
            ),
          ),
        )
      : null,

    entry.agents && entry.agents.length > 0
      ? h.ul.attr("aria-label", "Agents").class("space-y-1.5 text-xs").children(
          entry.agents.map((choice, index) =>
            h.li.key(String(index)).attr("data-agent-choice", choice.agent ?? "").class("flex items-start gap-2").children(
              ProviderLogo(h, { protocol: choice.instanceId }),
              h.span.class("min-w-0 break-words").children(
                h.span.class("font-medium").children(choice.agent ?? "Unnamed agent"),
                h.span.class("text-muted-foreground").children(` on ${choiceDetails(choice).join(", ")}`),
              ),
            ),
          ),
        )
      : null,

    artifact || childRunId || sessionId
      ? h.div.class("flex flex-wrap items-center gap-x-4 gap-y-2").children(
          artifact
            ? h.a
                .attrs({ href: artifactUrl(opts.runId, storedFilename(artifact.uri)), target: "_blank", rel: "noreferrer" })
                .class("inline-flex min-w-0 items-center gap-1.5 text-xs text-sky-400 hover:underline")
                .children(
                  Icon(h, FileIcon, { class: "size-3.5" }),
                  h.span.class("min-w-0 break-all").children(storedFilename(artifact.uri)),
                  h.span.class("shrink-0 text-muted-foreground").children(fmtBytes(artifact.bytes)),
                )
            : null,
          childRunId
            ? Button(h, { variant: "outline", size: "xs" })
                .on("click", () => actions.onOpenRun(childRunId))
                .children(Icon(h, GitBranchIcon, { class: "size-3" }), "Open the child run")
            : null,
          sessionId
            ? Button(h, { variant: "outline", size: "xs" })
                .on("click", () => actions.onOpenAgent(entry.name, sessionId))
                .children(Icon(h, BotIcon, { class: "size-3" }), "Agent Thread")
            : null,
        )
      : null,

    entry.kind === "review" && entry.status === "waiting" && !isTerminalRunStatus(actions.runStatus) ? ReviewItButton(h, actions.onReview(entry)) : null,

    entry.show === undefined
      ? null
      : h.div.class("space-y-1 text-sm").children(
          h.h4.class("text-xs text-muted-foreground").children("Shown to the reviewer"),
          h.div.attr("tabindex", "0").class("max-h-56 overflow-y-auto").children(Value(h, entry.show, shownFiles(opts.runId, entry.show))),
        ),

    output !== null && outcome !== null
      ? outcome.ok
        ? JsonViewer(h, "Output", output, { tone: "success" })
        : JsonViewer(h, `Error: ${outcome.error.signature}`, output, { tone: "error" })
      : null,

    canRewindTo(entry)
      ? h.div.class("space-y-2 border-t border-border/50 pt-3").children(
          Textarea(h, {
            class: "min-h-14 text-xs",
            props: { value: actions.noteOf(entry) },
            onUpdate: ({ value }) => actions.onNote(entry, value),
          })
            .attr("aria-label", `Note for ${entry.name}`)
            .attr("placeholder", "What should it do differently? (optional)"),
          h.div.class("flex flex-wrap items-center justify-between gap-x-4 gap-y-2").children(
            h.p.class("text-xs text-muted-foreground").children(rewindHint(opts.entries, entry, actions.runStatus)),
            Button(h, { variant: "outline", size: "sm", class: "ml-auto", props: { disabled: actions.goingBackTo !== null } })
              .on("click", () => actions.onRewind(entry))
              .children(Icon(h, RotateCcwIcon, { class: "size-3.5" }), actions.goingBackTo === entryKey(entry) ? "Going back..." : `Go back to ${entry.name}`),
          ),
        )
      : null,
  );
};
