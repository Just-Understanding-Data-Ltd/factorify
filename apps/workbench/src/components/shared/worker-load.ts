/** How busy a worker's machine is, and what runs and waits on each of its queues. */
import type { Html } from "effect/ui/html";
import type { WorkerRow } from "@wb/domain/types";

type WorkerQueueLoad = NonNullable<WorkerRow["load"]>["queues"][number];

const RESOURCES: ReadonlyArray<{ readonly id: WorkerQueueLoad["resource"]; readonly name: string; readonly title: string }> = [
  { id: "gpu", name: "GPU", title: "GPU" },
  { id: "general", name: "General", title: "General (processor and memory)" },
  { id: "provider", name: "Provider", title: "Provider" },
];

const queueText = ({ limit, slots, running, waiting }: WorkerQueueLoad): string =>
  [
    `running ${running}/${limit}${slots === limit ? "" : ` · ${slots} slots`}`,
    `${waiting} waiting`,
    ...(running > limit ? ["over its limit until some finish"] : []),
  ].join(" · ");

/** A share from 0 to 1 as a bar with its number, or in words when it could not be read. */
const loadMeter = <Msg>(h: Html.H<Msg>, name: string, share: number | undefined, totalGb?: number) => {
  const percent = Math.round(Math.min(1, Math.max(0, share ?? 0)) * 100);
  const figure = share === undefined ? "cannot be read" : `${percent}%${totalGb === undefined ? "" : ` of ${Math.round(totalGb)} GB`}`;
  return h.div.class("space-y-1").children(
    h.div.class("flex items-center justify-between gap-2 text-[11px]").children(
      h.span.class("text-muted-foreground").children(name),
      h.span.class("font-mono").children(figure),
    ),
    share === undefined
      ? null
      : h.div
          .class("h-1.5 rounded-full bg-zinc-800 overflow-hidden")
          .attrs({ role: "meter", "aria-label": name, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(percent), "aria-valuetext": figure })
          .children(h.div.class("h-full rounded-full bg-sky-500/80").style({ width: `${percent}%` })),
  );
};

export const WorkerLoadView = <Msg>(h: Html.H<Msg>, { load, status }: Pick<WorkerRow, "load" | "status">) => {
  const said = (words: string) => h.div.class("text-[11px] text-muted-foreground").children(words);
  if (!load) {
    return h.div.class("basis-full").children(said("Its queues, processor and GPU are not known: it has just started, or is an older version."));
  }
  return h.div.class("basis-full space-y-2").children(
    status === "offline" ? said("As it last reported, before it went offline:") : null,
    h.div.class("grid grid-cols-1 sm:grid-cols-3 gap-x-4 gap-y-2").children(
      loadMeter(h, "Processor", load.cpuBusy),
      loadMeter(h, "GPU", load.gpuBusy),
      load.gpuMemoryFull === undefined ? null : loadMeter(h, "GPU memory", load.gpuMemoryFull, load.gpuMemoryTotalGb),
    ),
    load.queues.length === 0 ? said("It has no worker queues.") : null,
    RESOURCES.map(({ id, name, title }) => {
      const queues = load.queues.filter(({ resource }) => resource === id);
      const running = queues.reduce((sum, queue) => sum + queue.running, 0);
      return queues.length === 0
        ? null
        : h.div.key(id).class("space-y-0.5").children(
            said(`${title}: ${running} running`),
            h.ul.attr("aria-label", `${name} queues`).class("space-y-0.5 font-mono text-[11px]").children(
              queues.map((queue) =>
                h.li.key(queue.name).class("flex flex-wrap items-center justify-between gap-x-3").children(
                  h.span.class("break-all").children(queue.name),
                  h.span.class("text-muted-foreground").children(queueText(queue)),
                ),
              ),
            ),
          );
    }),
  );
};
