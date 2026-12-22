import type { Html } from "effect/ui/html";
import { JsonViewer } from "@wb/components/shared/json-viewer";
import type { RunWait } from "@wb/domain/run-waiting";
import { cn } from "@wb/lib/utils";

/** What a run waits for, a line each. Nothing for a run that waits for nothing. */
export const RunWaitsPanel = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly waits: ReadonlyArray<RunWait>;
    readonly onOpenRun: (runId: string) => Msg;
    readonly onSelectEntry: (name: string) => Msg;
  },
) => {
  if (opts.waits.length === 0) return null;
  const stuck = opts.waits.some((wait) => wait.stuck);
  return h.div
    .attrs({ "data-run-waits": "true", role: "status" })
    .class(
      cn(
        "rounded-lg border px-3 py-2 text-xs space-y-1",
        stuck ? "border-rose-500/40 bg-rose-950/20" : "border-amber-500/35 bg-amber-950/15",
      ),
    )
    .children(
      h.div.class("text-[10px] font-medium uppercase tracking-wider text-muted-foreground").children("Waiting for"),
      opts.waits.map(({ text, stuck: needsHelp, entryName, childRunId, show }) =>
        h.div.key(text).class("flex flex-wrap items-center gap-2").children(
          h.span.class(needsHelp ? "text-rose-200" : "text-foreground").children(text),
          childRunId !== undefined
            ? h.button
                .attr("type", "button")
                .class("text-sky-400 hover:underline")
                .on("click", () => opts.onOpenRun(childRunId))
                .children("Open")
            : entryName !== undefined
              ? h.button
                  .attr("type", "button")
                  .class("text-sky-400 hover:underline")
                  .on("click", () => opts.onSelectEntry(entryName))
                  .children("Show")
              : null,
          show === undefined ? null : JsonViewer(h, "To review", show, { class: "basis-full" }),
        ),
      ),
    );
};
