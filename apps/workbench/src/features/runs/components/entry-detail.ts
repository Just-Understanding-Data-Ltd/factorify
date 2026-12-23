import { artifactUrl, listed } from "@factorify/application/control-plane/schemas";
import { isNote, type RunEntry } from "@factorify/sdk/protocol";
import type { Html } from "effect/ui/html";
import { JsonViewer } from "@wb/features/runs/components/json-viewer";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Textarea } from "@wb/components/ui/textarea";
import { choiceDetails } from "@wb/lib/arm-agents";
import { canRewindTo, criteriaOf, doneAgainWith, entryDurationMs, outcomeText, valueText } from "@wb/lib/run-entries";
import { fmtBytes, fmtDateTime, fmtDuration, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, CheckIcon, FileIcon, GitBranchIcon, RotateCcwIcon, XIcon } from "@wb/lib/icons";

/** The name a file was stored under: the end of its storage URI. */
const storedFilename = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);

/** What an entry's page offers to do, shared by the entry list and the graph. */
export interface EntryActions<Msg> {
  readonly runStatus: string;
  readonly resuming: boolean;
  readonly onRewind: (name: string) => Msg;
  readonly onOpenRun: (runId: string) => Msg;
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
    /** Lets the person say what to do differently; the step they go back to is given it. */
    readonly note?: { readonly value: string; readonly onInput: (value: string) => Msg };
  },
) => {
  const { entry, actions, note } = opts;
  const { artifact, childRunId, outcome } = entry;
  const output = outcomeText(entry);
  const sessionId = actions.sessionOf(entry.name);
  const criteria = criteriaOf(entry);

  const facts: ReadonlyArray<readonly [label: string, value: string | null]> = [
    ["Started", fmtDateTime(entry.startedAt)],
    ["Finished", entry.finishedAt === null ? null : fmtDateTime(entry.finishedAt)],
    ["Wakes", entry.wakeAt === null ? null : fmtDateTime(entry.wakeAt)],
    ["Duration", entryDurationMs(entry) === null ? null : fmtDuration(entryDurationMs(entry))],
    ["Cost", entry.costMillicents === null ? null : fmtUsd(entry.costMillicents)],
    ["Score", entry.score === null ? null : String(entry.score)],
    ["Blockers", entry.blockers === null ? null : String(entry.blockers)],
    ["Attempt", String(entry.attempt)],
    ["Worker", entry.workerId],
  ];

  return h.div.class("space-y-3").children(
    h.dl.class("grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-x-5 gap-y-2").children(
      facts.flatMap(([label, value]) =>
        value === null
          ? []
          : [
              h.div.key(label).class("min-w-0").children(
                h.dt.class("text-[10px] font-medium uppercase tracking-wider text-muted-foreground/75").children(label),
                h.dd.class("text-xs font-mono truncate mt-0.5").attr("title", value).children(value),
              ),
            ],
      ),
    ),

    criteria.length > 0
      ? h.ul.attr("aria-label", "Criteria").class("space-y-1 text-xs").children(
          criteria.map(({ id, score, passed, evidence }) =>
            h.li.key(id).attr("data-criterion", id).class("flex items-baseline gap-2").children(
              h.span.class(`inline-flex shrink-0 items-center gap-1 font-mono ${passed ? "text-emerald-300" : "text-rose-300"}`).children(
                Icon(h, passed ? CheckIcon : XIcon, { class: "size-3.5 self-center" }),
                `${passed ? "passed" : "failed"} ${score}`,
              ),
              h.span.class("shrink-0 font-mono font-medium").children(id),
              h.span.class("min-w-0 break-words text-muted-foreground").children(evidence),
            ),
          ),
        )
      : null,

    entry.agents && entry.agents.length > 0
      ? h.ul.attr("aria-label", "Agents").class("space-y-1 text-xs font-mono").children(
          entry.agents.map((choice, index) =>
            h.li.key(String(index)).attr("data-agent-choice", choice.agent ?? "").class("flex flex-wrap items-center gap-1.5").children(
              Icon(h, BotIcon, { class: "size-3.5 text-muted-foreground" }),
              h.span.class("font-medium").children(choice.agent ?? "unnamed agent"),
              choiceDetails(choice).map((detail) =>
                Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).key(detail).children(detail),
              ),
            ),
          ),
        )
      : null,

    artifact || childRunId || sessionId
      ? h.div.class("flex flex-wrap items-center gap-2").children(
          artifact
            ? h.a
                .attrs({
                  href: artifactUrl(opts.runId, storedFilename(artifact.uri)),
                  target: "_blank",
                  rel: "noreferrer",
                  title: artifact.uri,
                })
                .class("inline-flex items-center gap-1.5 text-xs font-mono text-sky-400 hover:underline")
                .children(
                  Icon(h, FileIcon, { class: "size-3.5" }),
                  `${storedFilename(artifact.uri)} · ${artifact.mimeType} · ${fmtBytes(artifact.bytes)}`,
                )
            : null,
          childRunId
            ? Button(h, { variant: "outline", size: "xs" })
                .on("click", () => actions.onOpenRun(childRunId))
                .children(Icon(h, GitBranchIcon, { class: "size-3" }), `Child run ${childRunId}`)
            : null,
          sessionId
            ? Button(h, { variant: "outline", size: "xs" })
                .on("click", () => actions.onOpenAgent(entry.name, sessionId))
                .children(Icon(h, BotIcon, { class: "size-3" }), "Agent Thread")
            : null,
        )
      : null,

    entry.show === undefined ? null : JsonViewer(h, "To review", valueText(entry.show)),

    output !== null && outcome !== null
      ? outcome.ok
        ? JsonViewer(h, "Output", output, { tone: "success" })
        : JsonViewer(h, `Error: ${outcome.error.signature}`, output, { tone: "error" })
      : null,

    canRewindTo(entry)
      ? h.div.class("space-y-2").children(
          note
            ? Textarea(h, {
                class: "min-h-[60px] text-xs",
                props: { value: note.value },
                onUpdate: ({ value }) => note.onInput(value),
              })
                .attr("aria-label", `Note for ${entry.name}`)
                .attr("placeholder", "What should it do differently? (optional)")
            : null,
          h.div.class("flex flex-wrap items-center justify-end gap-3").children(
            h.span.class("text-[11px] text-muted-foreground").children(rewindHint(opts.entries, entry, actions.runStatus)),
            Button(h, { variant: "outline", size: "sm", props: { disabled: actions.resuming } })
              .on("click", () => actions.onRewind(entry.name))
              .children(Icon(h, RotateCcwIcon, { class: "size-3.5" }), actions.resuming ? "Rewinding..." : `Rewind to ${entry.name}`),
          ),
        )
      : null,
  );
};
