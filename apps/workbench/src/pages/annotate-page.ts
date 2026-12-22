import { Effect, Queue, Schema, Stream } from "effect";
import { Head, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { JsonViewer } from "@wb/components/shared/json-viewer";
import { PageTitle } from "@wb/components/shared/page-title";
import { runColumns } from "@wb/components/shared/run-columns";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TABLE_URL_SEARCH_FIELDS, TableChange } from "@wb/domain/table-url-state";
import { Input } from "@wb/components/ui/input";
import { Textarea } from "@wb/components/ui/textarea";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { resolvePrimaryMedia } from "@wb/domain/media";
import { annotateQueueSearch } from "@wb/domain/annotate-queue";
import { annotateHotkey } from "@wb/domain/hotkeys";
import { RUN_WAITING_FOR_HUMAN } from "@wb/domain/run-status";
import type { RunRow } from "@wb/domain/types";
import { fmtBytes } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  GitBranchIcon,
  Settings2Icon,
  XIcon,
} from "@wb/lib/icons";
import {
  answeredBy,
  ApprovalsQuery,
  loadedOr,
  refresh,
  ResetAnnotationViewCommand,
  RunDetailQuery,
  RunsListQuery,
  SaveAnnotationViewCommand,
  SubmitVerdictCommand,
} from "@wb/queries";
import { navigatePush, navigateTable, openRun, WorkbenchRoute } from "@wb/routes";

const DetailMsg = UiSchema.TaggedEnum({
  InspectWorkflow: {},
  NextRun: {},
  ToggleTag: { tag: Schema.String },
  NoteChanged: { value: Schema.String },
  SetSlideIdx: { idx: Schema.Number },
  SubmitVerdict: { decision: Schema.Literals(["approve", "reject"]), verdict: Schema.Literals(["good", "bad"]) },
  ToggleCustomize: {},
  ToggleAutoPlay: {},
  ToggleAutoAdvance: {},
  QuickTagsChanged: { value: Schema.String },
  SaveCustomize: {},
  ResetCustomize: {},
  HotkeyPressed: { key: Schema.String },
  VerdictSent: { message: Schema.String, advance: Schema.Boolean },
  VerdictFailed: { message: Schema.String },
  ViewSaved: { message: Schema.String },
  ViewFailed: { message: Schema.String },
});

const verdictEnds = answeredBy((message) => DetailMsg.VerdictFailed({ message }));
const viewEnds = answeredBy((message) => DetailMsg.ViewFailed({ message }));

/** What the page has of a verdict that is not sent yet. */
const NO_VERDICT = { selectedTags: [], noteDraft: "", slideIdx: 0 };
/** What is changed of the view and not saved yet; a null follows the saved view. */
const NO_CUSTOM_VIEW = { customAutoPlay: null, customAutoAdvance: null, customTagsDraft: null };

const keyboardStream: Stream.Stream<string> = Stream.callback<string>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (typeof window === "undefined") return null;
      const handler = (e: KeyboardEvent) => {
        const target = e.target instanceof HTMLElement ? e.target : null;
        const k = annotateHotkey({
          key: e.key,
          repeat: e.repeat,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          targetTag: target?.tagName ?? "",
          targetEditable: target?.isContentEditable ?? false,
        });
        if (k) Queue.offerUnsafe(queue, k);
      };
      window.addEventListener("keydown", handler);
      return handler;
    }),
    (handler) =>
      Effect.sync(() => {
        if (handler && typeof window !== "undefined") {
          window.removeEventListener("keydown", handler);
        }
      }),
  ),
);

export const AnnotateDetailPanel = Html.component({
  name: "AnnotateDetailPanel",
  props: Schema.Struct({
    runId: Schema.String,
    nextRunId: Schema.NullOr(Schema.String),
    queueCount: Schema.Number,
    factoryFilter: Schema.optional(Schema.String),
    unannotatedOnlyFilter: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    selectedTags: Schema.Array(Schema.String),
    noteDraft: Schema.String,
    slideIdx: Schema.Number,
    submitting: Schema.Boolean,
    customizeOpen: Schema.Boolean,
    customAutoPlay: Schema.NullOr(Schema.Boolean),
    customAutoAdvance: Schema.NullOr(Schema.Boolean),
    customTagsDraft: Schema.NullOr(Schema.String),
  }),
  message: DetailMsg,
  queries: {
    approvals: { query: ApprovalsQuery, args: () => ({}) },
    detail: {
      query: RunDetailQuery,
      args: ({ props }) => ({ runId: props.runId }),
    },
  },
}).make({
  init: () => ({
    ...NO_VERDICT,
    ...NO_CUSTOM_VIEW,
    submitting: false,
    customizeOpen: false,
  }),
  subscriptions: () => [
    Subscription.make(
      "workbench/AnnotateHotkeys",
      keyboardStream.pipe(Stream.map((key) => DetailMsg.HotkeyPressed({ key }))),
    ),
  ],
  update: ($, message) => {
    const detail = loadedOr($.queries.detail, null);
    /** Moves to the next run while keeping the queue's filters; null when there is none. */
    const nextRunNavigation = () =>
      $.props.nextRunId
        ? navigatePush(
            WorkbenchRoute.AnnotateRun({
              params: { runId: $.props.nextRunId },
              search: annotateQueueSearch({ factory: $.props.factoryFilter, unannotatedOnly: $.props.unannotatedOnlyFilter }),
            }),
          )
        : null;

    const skip = () => {
      const nav = nextRunNavigation();
      return nav ? $.evolve(NO_VERDICT).run(nav) : $.model;
    };

    const submitVerdict = (decision: "approve" | "reject", verdict: "good" | "bad") => {
      if (!detail || $.model.submitting) return $.model;
      const cur = detail.run;
      const approvals = loadedOr($.queries.approvals, undefined);
      const pending = approvals?.find((a) => a.run_id === cur.id && a.status === "pending");
      // A verdict without its approval is only written down, and the run would wait on.
      if (!approvals || (cur.status === RUN_WAITING_FOR_HUMAN && !pending)) {
        const waits = toast.error({ id: "ann-err", title: "Not sent yet", description: "The approval this run waits for has not loaded. Try again in a moment." });
        return $.send(ToastProvider, waits).run(refresh("all"));
      }
      const autoAdv = $.model.customAutoAdvance ?? detail.viewConfig.autoAdvance;
      return $.evolve({ submitting: true }).run(
        SubmitVerdictCommand.make({
          runId: cur.id,
          factoryId: cur.factory_id,
          ...(pending ? { approvalId: pending.id } : {}),
          decision,
          verdict,
          reviewer: "operator",
          ...($.model.noteDraft.trim() ? { note: $.model.noteDraft.trim() } : {}),
          tags: [...$.model.selectedTags],
        }).pipe(verdictEnds(() => DetailMsg.VerdictSent({ message: `Recorded "${verdict}" for ${cur.id}`, advance: autoAdv }))),
      );
    };

    return DetailMsg.match(message, {
      InspectWorkflow: () => $.run(openRun($.props.runId)),
      NextRun: skip,
      ToggleTag: ({ tag }) =>
        $.evolve({
          selectedTags: $.model.selectedTags.includes(tag)
            ? $.model.selectedTags.filter((t) => t !== tag)
            : [...$.model.selectedTags, tag],
        }),
      NoteChanged: ({ value }) => $.evolve({ noteDraft: value }),
      SetSlideIdx: ({ idx }) => $.evolve({ slideIdx: Math.max(0, idx) }),
      SubmitVerdict: ({ decision, verdict }) => submitVerdict(decision, verdict),
      HotkeyPressed: ({ key }) => {
        if (key === "g") return submitVerdict("approve", "good");
        if (key === "b") return submitVerdict("reject", "bad");
        return key === "n" ? skip() : $.model;
      },
      ToggleCustomize: () => $.evolve({ customizeOpen: !$.model.customizeOpen }),
      ToggleAutoPlay: () => $.evolve({ customAutoPlay: !($.model.customAutoPlay ?? detail?.viewConfig.autoPlay ?? true) }),
      ToggleAutoAdvance: () => $.evolve({ customAutoAdvance: !($.model.customAutoAdvance ?? detail?.viewConfig.autoAdvance ?? true) }),
      QuickTagsChanged: ({ value }) => $.evolve({ customTagsDraft: value }),
      SaveCustomize: () => {
        if (!detail) return $.model;
        const baseCfg = detail.viewConfig;
        const tags =
          $.model.customTagsDraft !== null
            ? $.model.customTagsDraft.split(",").map((s) => s.trim()).filter(Boolean)
            : baseCfg.quickTags;
        const nextCfg = {
          ...baseCfg,
          autoPlay: $.model.customAutoPlay ?? baseCfg.autoPlay,
          autoAdvance: $.model.customAutoAdvance ?? baseCfg.autoAdvance,
          quickTags: tags,
        };
        return $.run(
          SaveAnnotationViewCommand.make({ factoryId: baseCfg.factoryId, config: nextCfg }).pipe(viewEnds(() => DetailMsg.ViewSaved({ message: "Annotation dashboard preferences saved" }))),
        );
      },
      ResetCustomize: () => {
        if (!detail) return $.model;
        return $.evolve(NO_CUSTOM_VIEW).run(
          ResetAnnotationViewCommand.make({ factoryId: detail.viewConfig.factoryId }).pipe(viewEnds(() => DetailMsg.ViewSaved({ message: "Reset annotation view to factory defaults" }))),
        );
      },
      VerdictSent: ({ message: text, advance }) => {
        const next = $.send(ToastProvider, toast.success({ id: `ann-${text}`, title: text })).evolve({ ...NO_VERDICT, submitting: false });
        const nav = advance ? nextRunNavigation() : null;
        return nav ? next.run(nav) : next;
      },
      VerdictFailed: ({ message: text }) =>
        $.send(ToastProvider, toast.error({ id: "ann-err", title: "Annotation failed", description: text })).evolve({ submitting: false }),
      ViewSaved: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `ann-${text}`, title: text })).evolve({ customizeOpen: false }),
      ViewFailed: ({ message: text }) =>
        $.send(ToastProvider, toast.error({ id: "ann-err", title: "Annotation view not saved", description: text })),
    });
  },
  view: (h, model) =>
    QueryView(h, h.queries.detail, {
      errorTitle: "Unable to load run for annotation",
      render: (detail) => {
        const { run, artifacts, enrichments, viewConfig } = detail;
        const media = resolvePrimaryMedia(run, artifacts, enrichments);
        const autoPlay = model.customAutoPlay ?? viewConfig.autoPlay;
        const autoAdvance = model.customAutoAdvance ?? viewConfig.autoAdvance;
        const quickTags =
          viewConfig.quickTags.length > 0
            ? viewConfig.quickTags
            : ["hook-weak", "audio-clip", "visual-glitch", "pacing-great", "ready-to-post"];
        const slideIdx = media.slides.length > 0 ? Math.min(model.slideIdx, media.slides.length - 1) : 0;
        const currentSlide = media.slides[slideIdx];

        return h.div.class("grid grid-cols-1 lg:grid-cols-[1fr_360px] gap-4 items-start").children(
          Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
            CardHeader(h, { class: "py-2" }).children(
              h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                h.div.class("flex flex-wrap items-center gap-2 min-w-0").children(
                  StatusBadge(h, run.status),
                  h.span.class("font-medium text-sm truncate").children(run.title),
                ),
                h.div.class("flex items-center gap-1.5").children(
                  Button(h, { variant: "outline", size: "xs" })
                    .on("click", () => DetailMsg.ToggleCustomize())
                    .children(Icon(h, Settings2Icon, { class: "size-3.5" }), "Customize"),
                  Button(h, { variant: "ghost", size: "xs" })
                    .on("click", () => DetailMsg.InspectWorkflow())
                    .children(
                      Icon(h, GitBranchIcon, { class: "size-3.5" }),
                      "Inspect Workflow",
                      Icon(h, ArrowRightIcon, { class: "size-3" }),
                    ),
                ),
              ),
            ),
            CardContent(h, { class: "space-y-3" }).children(
              detail.toReview.map(({ name, text }) => JsonViewer(h, `To review: ${name}`, text).key(name)),
              h.div
                .class("w-full h-[320px] sm:h-[420px] lg:h-[500px] rounded-xl bg-black border border-border/60 flex items-center justify-center overflow-hidden relative")
                .attrs({ "data-fixed-media-stage": "true" })
                .children(
                  media.kind === "video" && media.url
                    ? h.video
                        .key(media.url)
                        .attrs({
                          src: media.url,
                          controls: "",
                          ...(autoPlay ? { autoplay: "" } : {}),
                          playsinline: "",
                          preload: "auto",
                        })
                        .class("w-full h-full object-contain")
                    : media.kind === "carousel" && currentSlide?.mediaUrl
                      ? h.div.class("w-full h-full relative flex items-center justify-center").children(
                          h.img
                            .key(currentSlide.mediaUrl)
                            .attrs({ src: currentSlide.mediaUrl, alt: currentSlide.filename })
                            .class("max-w-full max-h-full object-contain"),
                          h.div.class("absolute bottom-3 inset-x-3 flex items-center justify-between").children(
                            Button(h, { variant: "secondary", size: "xs" })
                              .on("click", () => DetailMsg.SetSlideIdx({ idx: Math.max(0, slideIdx - 1) }))
                              .children(Icon(h, ChevronLeftIcon, { class: "size-3.5" }), "Prev"),
                            Badge(h, { variant: "secondary", class: "font-mono text-xs" }).children(
                              `Slide ${slideIdx + 1} / ${media.slides.length}`,
                            ),
                            Button(h, { variant: "secondary", size: "xs" })
                              .on("click", () => DetailMsg.SetSlideIdx({ idx: Math.min(media.slides.length - 1, slideIdx + 1) }))
                              .children("Next", Icon(h, ChevronRightIcon, { class: "size-3.5" })),
                          ),
                        )
                      : media.kind === "image" && media.url
                        ? h.img.attrs({ src: media.url, alt: run.title }).class("max-w-full max-h-full object-contain")
                        : media.kind === "audio" && media.url
                          ? h.audio
                              .attrs({ src: media.url, controls: "", ...(autoPlay ? { autoplay: "" } : {}) })
                              .class("w-full max-w-md")
                          : h.div.class("text-xs text-muted-foreground p-6 text-center").children(
                              "No previewable media artifact attached to this run yet.",
                            ),
                ),

              media.probeSummary
                ? h.div.class("flex flex-wrap items-center gap-2 text-[11px] font-mono text-muted-foreground").children(
                    Badge(h, { variant: "outline", class: "text-[10px]" }).children("probed"),
                    media.probeSummary.width && media.probeSummary.height
                      ? h.span.children(`${media.probeSummary.width}x${media.probeSummary.height}`)
                      : null,
                    media.probeSummary.aspectRatioCategory ? h.span.children(media.probeSummary.aspectRatioCategory) : null,
                    media.probeSummary.durationSeconds ? h.span.children(`${media.probeSummary.durationSeconds.toFixed(1)}s`) : null,
                    media.probeSummary.sizeBytes ? h.span.children(fmtBytes(media.probeSummary.sizeBytes)) : null,
                  )
                : null,
            ),
          ),

          h.div.class("space-y-4").children(
            Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
              CardHeader(h).children(
                h.div.class("flex items-center justify-between").children(
                  CardTitle(h, { class: "text-sm" }).children("1-Tap Verdict"),
                  h.span.class("font-mono text-xs text-muted-foreground").children(`${h.props.queueCount} in queue`),
                ),
              ),
              CardContent(h, { class: "space-y-3" }).children(
                h.div.class("grid grid-cols-2 gap-2").children(
                  Button(h, {
                    size: "lg",
                    class: "bg-emerald-600 hover:bg-emerald-500 text-white font-semibold", props: { disabled: model.submitting },
                  })
                    .on("click", () => DetailMsg.SubmitVerdict({ decision: "approve", verdict: "good" }))
                    .children(Icon(h, CheckIcon, { class: "size-4" }), "Good [G]"),
                  Button(h, { variant: "destructive", size: "lg", class: "font-semibold", props: { disabled: model.submitting } })
                    .on("click", () => DetailMsg.SubmitVerdict({ decision: "reject", verdict: "bad" }))
                    .children(Icon(h, XIcon, { class: "size-4" }), "Bad [B]"),
                ),

                h.div.class("space-y-1.5").children(
                  h.div.class("text-[11px] text-muted-foreground").children("Quick Tags"),
                  h.div.class("flex flex-wrap gap-1.5").children(
                    quickTags.map((tag) => {
                      const active = model.selectedTags.includes(tag);
                      return Button(h, {
                        variant: active ? "default" : "outline",
                        size: "xs",
                        class: "font-mono text-[11px]",
                      })
                        .key(tag)
                        .on("click", () => DetailMsg.ToggleTag({ tag }))
                        .children(tag);
                    }),
                  ),
                ),

                h.div.class("space-y-1.5").children(
                  h.label.class("text-[11px] text-muted-foreground").children("Reviewer Note"),
                  Textarea(h, {
                    class: "min-h-[84px] text-xs",
                    props: { value: model.noteDraft },
                    onUpdate: ({ value }) => DetailMsg.NoteChanged({ value }),
                  }).attr("placeholder", "Optional feedback for rubric calibration & GEPA..."),
                ),

                h.div.class("flex items-center justify-between pt-1").children(
                  h.div.class("text-[11px] font-mono text-muted-foreground").children(
                    `Rubric: ${run.rubric_score !== null ? `${run.rubric_score}/100` : "-"} · ${run.factory_id}`,
                  ),
                  Button(h, { variant: "outline", size: "xs", props: { disabled: !h.props.nextRunId } })
                    .on("click", () => DetailMsg.NextRun())
                    .children("Skip / Next [N]", Icon(h, ArrowRightIcon, { class: "size-3" })),
                ),
              ),
            ),

            model.customizeOpen
              ? Card(h, { size: "sm", class: "bg-zinc-950/90 border-sky-500/30" }).children(
                  CardHeader(h).children(CardTitle(h, { class: "text-sm" }).children("Customize Annotation View")),
                  CardContent(h, { class: "space-y-3 text-xs" }).children(
                    h.div.class("flex items-center justify-between").children(
                      h.span.children("Auto-play video with sound"),
                      Button(h, { variant: autoPlay ? "default" : "outline", size: "xs" })
                        .on("click", () => DetailMsg.ToggleAutoPlay())
                        .children(autoPlay ? "ON" : "OFF"),
                    ),
                    h.div.class("flex items-center justify-between").children(
                      h.span.children("Auto-advance after verdict"),
                      Button(h, { variant: autoAdvance ? "default" : "outline", size: "xs" })
                        .on("click", () => DetailMsg.ToggleAutoAdvance())
                        .children(autoAdvance ? "ON" : "OFF"),
                    ),
                    h.div.class("space-y-1").children(
                      h.label.class("text-[11px] text-muted-foreground").children("Quick Tags (comma separated)"),
                      Input(h, {
                        class: "h-8 text-xs font-mono",
                        props: { value: model.customTagsDraft ?? quickTags.join(", ") },
                        onUpdate: ({ value }) => DetailMsg.QuickTagsChanged({ value }),
                      }),
                    ),
                    h.div.class("flex items-center justify-between gap-2").children(
                      Button(h, { variant: "ghost", size: "xs" })
                        .on("click", () => DetailMsg.ResetCustomize())
                        .children("Reset Default"),
                      Button(h, { size: "xs" })
                        .on("click", () => DetailMsg.SaveCustomize())
                        .children("Save Layout"),
                    ),
                  ),
                )
              : null,
          ),
        );
      },
    }),
});

const AnnotatePageMsg = UiSchema.TaggedEnum({
  ToggleUnannotatedOnly: {},
  SetViewMode: { mode: Schema.Literals(["queue", "table"]) },
  TableChanged: { change: TableChange },
  OpenRunInQueue: { runId: Schema.String },
  OpenWorkflow: { runId: Schema.String },
});

export const AnnotatePage = Html.component({
  name: "AnnotatePage",
  props: Schema.Struct({
    ...TABLE_URL_SEARCH_FIELDS,
    runId: Schema.optional(Schema.String),
    factory: Schema.optional(Schema.String),
    unannotatedOnly: Schema.optional(Schema.String),
    view: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({}),
  message: AnnotatePageMsg,
  queries: {
    runs: {
      query: RunsListQuery,
      args: ({ props }) => ({
        ...(props.factory ? { factoryId: props.factory } : {}),
        unannotatedOnly: props.unannotatedOnly !== "false",
        limit: 100,
      }),
    },
  },
}).make({
  init: () => ({}),
  head: () => [Head.title("Annotate · Factorify")],
  update: ($, msg) => {
    const list = (change: { readonly [key: string]: string | null }) => WorkbenchRoute.Annotate({ search: mergeUrlSearch($.props, change) });
    return AnnotatePageMsg.match(msg, {
      ToggleUnannotatedOnly: () => $.run(navigatePush(list({ unannotatedOnly: $.props.unannotatedOnly === "false" ? "true" : "false", page: null }))),
      SetViewMode: ({ mode }) => $.run(navigatePush(list({ view: mode }))),
      TableChanged: ({ change }) => $.run(navigateTable(change, list({ view: "table", ...change.search }))),
      OpenRunInQueue: ({ runId }) =>
        $.run(navigatePush(WorkbenchRoute.AnnotateRun({ params: { runId }, search: mergeUrlSearch($.props, { view: "queue" }) }))),
      OpenWorkflow: ({ runId }) => $.run(openRun(runId)),
    });
  },
  view: (h) => {
    const unannotatedOnly = h.props.unannotatedOnly !== "false";
    const viewMode: "queue" | "table" = h.props.view === "table" && !h.props.runId ? "table" : "queue";

    return h.div.class("space-y-4").children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        PageTitle(h, {
          title: "Annotate",
          text:
            viewMode === "queue"
              ? "Fast 1-tap quality review. Hotkeys: [G] Good · [B] Bad · [N] Next."
              : "Browse, filter, and sort runs for annotation. Click any row to open it in the 1-tap player.",
        }),
        h.div.class("flex flex-wrap items-center gap-2").children(
          h.div.class("inline-flex items-center rounded-md border border-border/70 bg-zinc-900 p-0.5").children(
            Button(h, { variant: viewMode === "queue" ? "default" : "ghost", size: "xs", class: "h-6" })
              .on("click", () => AnnotatePageMsg.SetViewMode({ mode: "queue" }))
              .children("1-Tap Queue"),
            Button(h, { variant: viewMode === "table" ? "default" : "ghost", size: "xs", class: "h-6" })
              .on("click", () => AnnotatePageMsg.SetViewMode({ mode: "table" }))
              .children("Table"),
          ),
          Button(h, { variant: unannotatedOnly ? "default" : "outline", size: "xs" })
            .on("click", () => AnnotatePageMsg.ToggleUnannotatedOnly())
            .children(unannotatedOnly ? "Unannotated Only" : "Showing All Runs"),
        ),
      ),

      QueryView(h, h.queries.runs, {
        emptyTitle: "All caught up!",
        emptyDescription: "No runs waiting for annotation in this filter.",
        isEmpty: (p) => p.runs.length === 0 && !h.props.runId,
        render: (runsPage) => {
          if (viewMode === "table") {
            const { status, factory, rubric, updated } = runColumns<typeof AnnotatePageMsg.Type>(h);
            const columns: ReadonlyArray<DataTableColumn<RunRow, typeof AnnotatePageMsg.Type>> = [
              status,
              {
                id: "run",
                header: "Run / Title",
                sortValue: (r) => r.title,
                render: (r) =>
                  h.div.class("flex flex-col max-w-[260px]").children(
                    h.span.class("text-xs font-medium text-foreground truncate").children(r.title),
                    h.span.class("font-mono text-[10px] text-muted-foreground truncate").children(r.id),
                  ),
              },
              factory,
              { ...rubric, header: "Rubric Score" },
              {
                id: "verdict",
                header: "Human Verdict",
                sortValue: (r) => r.human_verdict ?? "",
                render: (r) =>
                  r.human_verdict
                    ? Badge(h, {
                        variant: "outline",
                        class:
                          r.human_verdict === "good"
                            ? "font-mono text-[10px] bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                            : r.human_verdict === "bad"
                              ? "font-mono text-[10px] bg-rose-500/15 text-rose-300 border-rose-500/35"
                              : "font-mono text-[10px] bg-amber-500/15 text-amber-300 border-amber-500/35",
                      }).children(r.human_verdict)
                    : h.span.class("text-xs text-muted-foreground").children("unannotated"),
              },
              updated,
              {
                id: "actions",
                header: "Actions",
                align: "right",
                render: (r) =>
                  h.div.class("inline-flex items-center gap-1.5").children(
                    Button(h, { size: "xs" })
                      .on("click", () => AnnotatePageMsg.OpenRunInQueue({ runId: r.id }))
                      .children("Annotate"),
                    Button(h, { variant: "outline", size: "xs" })
                      .on("click", () => AnnotatePageMsg.OpenWorkflow({ runId: r.id }))
                      .children(Icon(h, GitBranchIcon, { class: "size-3" })),
                  ),
              },
            ];

            return DataTable(h, {
              rows: runsPage.runs,
              rowKey: (r) => r.id,
              columns,
              onRowClick: (r) => AnnotatePageMsg.OpenRunInQueue({ runId: r.id }),
              search: {
                placeholder: "Filter annotation queue by title, run ID, factory, verdict...",
                words: (r) => [r.title, r.id, r.factory_id, r.human_verdict],
              },
              toolbarRight: (found) => Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(`${found.length} runs`),
              url: readTableUrlState(h.props, "updated"),
              onChange: (change) => AnnotatePageMsg.TableChanged({ change }),
            });
          }

          const targetRunId = h.props.runId ?? runsPage.runs[0]?.id;
          if (!targetRunId) return h.div.class("text-xs text-muted-foreground").children("No run selected.");
          const idx = runsPage.runs.findIndex((r) => r.id === targetRunId);
          const nextRunId =
            runsPage.runs.length > 1
              ? runsPage.runs[(idx >= 0 ? idx + 1 : 0) % runsPage.runs.length]?.id ?? null
              : null;
          return AnnotateDetailPanel(h, {
            key: targetRunId,
            props: {
              runId: targetRunId,
              nextRunId: nextRunId === targetRunId ? null : nextRunId,
              queueCount: runsPage.runs.length,
              ...(h.props.factory ? { factoryFilter: h.props.factory } : {}),
              ...(h.props.unannotatedOnly ? { unannotatedOnlyFilter: h.props.unannotatedOnly } : {}),
            },
          });
        },
      }),
    );
  },
});
