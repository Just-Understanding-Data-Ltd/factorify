import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { WebhooksSection } from "@wb/pages/webhooks-section";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { FormModal } from "@wb/components/ui/form-modal";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { Textarea } from "@wb/components/ui/textarea";
import {
  ArmBuilderStateSchema,
  ArmPayloadSelector,
  buildInitialDraftValues,
  initialArmBuilderState,
  serializeTypedDraftToJson,
} from "@wb/components/workflows/arm-payload-selector";
import { formatWorkbenchError } from "@wb/domain/errors";
import { scheduleTriggerToast } from "@wb/domain/action-outcome";
import type { FactoryPayloadField, WorkflowScheduleRow } from "@wb/domain/types";
import { fmtDateTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import {
  ArrowRightIcon,
  CalendarDaysIcon,
  PlusIcon,
  RefreshCcwIcon,
  SendIcon,
  Trash2Icon,
} from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";
import {
  BanditsQuery,
  CreateBanditArmCommand,
  CreateScheduleCommand,
  DeleteScheduleCommand,
  FactoriesQuery,
  RefreshTagsCommand,
  SchedulesQuery,
  TriggerScheduleCommand,
  UpdateScheduleCommand,
} from "@wb/queries";
import { navigatePush, WorkbenchRoute } from "@wb/routes";

const TIMEZONES = ["UTC", "Europe/London", "America/New_York", "America/Los_Angeles"] as const;
const OVERLAP_POLICIES = [
  { value: "skip", label: "skip (ignore if previous still running)" },
  { value: "buffer_one", label: "buffer_one (run once previous finishes)" },
  { value: "allow", label: "allow (overlap concurrently)" },
  { value: "cancel_other", label: "cancel_other (cancel active, start new)" },
] as const;

const SchedMsg = UiSchema.TaggedEnum({
  Refresh: {},
  ToggleCreateForm: {},
  NameChanged: { value: Schema.String },
  FactoryChanged: { value: Schema.String },
  ArmChanged: { value: Schema.String },
  ToggleArmBuilder: {},
  ArmSlugChanged: { value: Schema.String },
  ArmRoleChanged: { role: Schema.Literals(["baseline", "gepa", "mipro", "explore", "custom"]) },
  ArmStatusChanged: { status: Schema.Literals(["active", "candidate"]) },
  ArmFieldChanged: { key: Schema.String, value: Schema.String },
  SubmitCreateArm: {},
  ArmCreated: { armId: Schema.String, slug: Schema.String },
  QueueChanged: { value: Schema.String },
  CronChanged: { value: Schema.String },
  TimezoneChanged: { value: Schema.String },
  OverlapChanged: { value: Schema.Literals(["skip", "allow", "buffer_one", "cancel_other"]) },
  BatchSizeChanged: { value: Schema.String },
  PayloadChanged: { value: Schema.String },
  SubmitCreate: {},
  ToggleStatus: { scheduleId: Schema.String, nextStatus: Schema.Literals(["active", "paused"]) },
  TriggerNow: { scheduleId: Schema.String, name: Schema.String },
  DeleteSchedule: { scheduleId: Schema.String, name: Schema.String },
  OpenRun: { runId: Schema.String },
  ActionDone: { message: Schema.String, resetForm: Schema.optional(Schema.Boolean) },
  ActionWarning: { message: Schema.String },
  ActionError: { message: Schema.String },
});

const statusBadgeTone = (status: WorkflowScheduleRow["status"]): string =>
  status === "active"
    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
    : "bg-zinc-500/15 text-zinc-300 border-zinc-500/35";

export const SchedulesPage = Html.component({
  name: "SchedulesPage",
  props: Schema.Struct({}),
  model: Schema.Struct({
    showCreate: Schema.Boolean,
    name: Schema.String,
    factoryId: Schema.String,
    armId: Schema.String,
    armBuilder: ArmBuilderStateSchema,
    queueId: Schema.String,
    cronExpr: Schema.String,
    timezone: Schema.String,
    overlapPolicy: Schema.Literals(["skip", "allow", "buffer_one", "cancel_other"]),
    batchSize: Schema.String,
    payloadJson: Schema.String,
    busy: Schema.Boolean,
  }),
  message: SchedMsg,
  queries: {
    schedules: { query: SchedulesQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
    bandits: { query: BanditsQuery, args: () => ({}) },
  },
}).make({
  init: () => ({
    showCreate: false,
    name: "",
    factoryId: "",
    armId: "auto",
    armBuilder: initialArmBuilderState,
    queueId: "default",
    cronExpr: "0 7 * * *",
    timezone: "Europe/London",
    overlapPolicy: "skip" as const,
    batchSize: "1",
    payloadJson: "{}",
    busy: false,
  }),
  head: () => [Head.title("Schedules · Factorify")],
  update: ($, message) =>
    SchedMsg.match(message, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "all" }).pipe(Command.asNoop)),
      ToggleCreateForm: () => $.evolve({ showCreate: !$.model.showCreate }),
      NameChanged: ({ value }) => $.evolve({ name: value }),
      FactoryChanged: ({ value }) =>
        $.evolve({
          factoryId: value,
          armId: "auto",
          armBuilder: { ...initialArmBuilderState, open: $.model.armBuilder.open },
        }),
      ArmChanged: ({ value }) => $.evolve({ armId: value }),
      ToggleArmBuilder: () => {
        const nextOpen = !$.model.armBuilder.open;
        const factories = $.queries.factories._tag === "Success" ? $.queries.factories.value : [];
        const activeFactory =
          factories.find((f) => f.id === $.model.factoryId) ?? factories[0];
        const fields: ReadonlyArray<FactoryPayloadField> = activeFactory?.payloadFields ?? [];
        return $.evolve({
          armBuilder: {
            ...$.model.armBuilder,
            open: nextOpen,
            values: nextOpen ? buildInitialDraftValues(fields) : $.model.armBuilder.values,
          },
        });
      },
      ArmSlugChanged: ({ value }) =>
        $.evolve({ armBuilder: { ...$.model.armBuilder, slug: value } }),
      ArmRoleChanged: ({ role }) =>
        $.evolve({ armBuilder: { ...$.model.armBuilder, role } }),
      ArmStatusChanged: ({ status }) =>
        $.evolve({ armBuilder: { ...$.model.armBuilder, status } }),
      ArmFieldChanged: ({ key, value }) =>
        $.evolve({
          armBuilder: {
            ...$.model.armBuilder,
            values: { ...$.model.armBuilder.values, [key]: value },
          },
        }),
      SubmitCreateArm: () => {
        const b = $.model.armBuilder;
        if (!b.slug.trim()) return $;
        const factories = $.queries.factories._tag === "Success" ? $.queries.factories.value : [];
        const activeFactory =
          factories.find((f) => f.id === $.model.factoryId) ?? factories[0];
        const resolvedFactoryId = activeFactory?.id ?? ($.model.factoryId || "example-editorial");
        const fields: ReadonlyArray<FactoryPayloadField> = activeFactory?.payloadFields ?? [];
        const configJson = serializeTypedDraftToJson(fields, b.values);
        return $.evolve({ armBuilder: { ...b, creating: true } }).run(
          CreateBanditArmCommand.make({
            factoryId: resolvedFactoryId,
            slug: b.slug.trim(),
            role: b.role,
            status: b.status,
            configJson,
          }).pipe(
            Command.match({
              onSuccess: (res) => SchedMsg.ArmCreated({ armId: res.arm.id, slug: res.arm.slug }),
              onFailure: (e) => SchedMsg.ActionError({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      ArmCreated: ({ armId, slug }) =>
        $.send(ToastProvider, toast.success({ id: `arm-${armId}`, title: `Created & selected arm "${slug}"` })).evolve({
          armId,
          armBuilder: initialArmBuilderState,
        }),
      QueueChanged: ({ value }) => $.evolve({ queueId: value }),
      CronChanged: ({ value }) => $.evolve({ cronExpr: value }),
      TimezoneChanged: ({ value }) => $.evolve({ timezone: value }),
      OverlapChanged: ({ value }) => $.evolve({ overlapPolicy: value }),
      BatchSizeChanged: ({ value }) => $.evolve({ batchSize: value }),
      PayloadChanged: ({ value }) => $.evolve({ payloadJson: value }),
      SubmitCreate: () => {
        const m = $.model;
        const factories = $.queries.factories._tag === "Success" ? $.queries.factories.value : [];
        const resolvedFactory = m.factoryId.trim() || factories[0]?.id || "example-editorial";
        if (!m.name.trim() || !m.cronExpr.trim()) return $;
        const batchNum = Math.max(1, Math.min(50, Number.parseInt(m.batchSize, 10) || 1));
        return $.evolve({ busy: true }).run(
          CreateScheduleCommand.make({
            name: m.name.trim(),
            factoryId: resolvedFactory,
            queueId: m.queueId.trim() || "default",
            armId: m.armId || "auto",
            cronExpr: m.cronExpr.trim(),
            timezone: m.timezone,
            overlapPolicy: m.overlapPolicy,
            batchSize: batchNum,
            payloadJson: m.payloadJson.trim() || "{}",
          }).pipe(
            Command.match({
              onSuccess: () =>
                SchedMsg.ActionDone({
                  message: `Created schedule "${m.name.trim()}"`,
                  resetForm: true,
                }),
              onFailure: (e) => SchedMsg.ActionError({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      ToggleStatus: ({ scheduleId, nextStatus }) =>
        $.evolve({ busy: true }).run(
          UpdateScheduleCommand.make({ scheduleId, status: nextStatus }).pipe(
            Command.match({
              onSuccess: () =>
                SchedMsg.ActionDone({
                  message: nextStatus === "paused" ? "Schedule paused" : "Schedule resumed",
                }),
              onFailure: (e) => SchedMsg.ActionError({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      TriggerNow: ({ scheduleId, name }) =>
        $.evolve({ busy: true }).run(
          TriggerScheduleCommand.make({ scheduleId }).pipe(
            Command.match({
              onSuccess: (r) => {
                const shown = scheduleTriggerToast(name, r);
                return shown.tone === "success"
                  ? SchedMsg.ActionDone({ message: shown.message })
                  : SchedMsg.ActionWarning({ message: shown.message });
              },
              onFailure: (e) => SchedMsg.ActionError({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      DeleteSchedule: ({ scheduleId, name }) =>
        $.evolve({ busy: true }).run(
          DeleteScheduleCommand.make({ scheduleId }).pipe(
            Command.match({
              onSuccess: () => SchedMsg.ActionDone({ message: `Deleted schedule "${name}"` }),
              onFailure: (e) => SchedMsg.ActionError({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      OpenRun: ({ runId }) => $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }))),
      ActionDone: ({ message: text, resetForm }) =>
        $.send(ToastProvider, toast.success({ id: `sched-${text}`, title: text })).evolve({
          busy: false,
          ...(resetForm ? { showCreate: false, name: "", payloadJson: "{}" } : {}),
        }),
      ActionWarning: ({ message: text }) =>
        $.send(ToastProvider, toast.warning({ id: `sched-${text}`, title: text })).evolve({ busy: false }),
      ActionError: ({ message: text }) =>
        $.send(ToastProvider, toast.error({ id: "sched-err", title: "Schedule action failed", description: text })).evolve({
          busy: false,
          armBuilder: { ...$.model.armBuilder, creating: false },
        }),
    }),
  view: (h, model) => {
    const factories = h.queries.factories._tag === "Success" ? h.queries.factories.value : [];
    const selectedFactoryObj = factories.find((f) => f.id === model.factoryId) ?? factories[0];
    const selectedFactory = selectedFactoryObj?.id || model.factoryId || "example-editorial";
    const payloadFields = selectedFactoryObj?.payloadFields ?? [];
    const allArms = h.queries.bandits._tag === "Success" ? h.queries.bandits.value.arms : [];
    let payloadValid = true;
    try {
      JSON.parse(model.payloadJson.trim() || "{}");
    } catch {
      payloadValid = false;
    }

    return QueryView(h, h.queries.schedules, {
      errorTitle: "Unable to load workflow schedules",
      onRetry: SchedMsg.Refresh(),
      render: (data) => {
        const activeCount = data.schedules.filter((s) => s.status === "active").length;
        const pausedCount = data.schedules.length - activeCount;
        const totalTriggered = data.schedules.reduce((acc, s) => acc + s.total_runs, 0);

        return h.div.class("space-y-5").children(
          // Header
          h.div.class("flex flex-wrap items-center justify-between gap-3").children(
            h.div.class("space-y-1").children(
              h.h1.class("text-xl sm:text-2xl font-semibold tracking-tight text-foreground flex items-center gap-2").children(
                Icon(h, CalendarDaysIcon, { class: "size-5 text-sky-400" }),
                "Workflow Schedules",
              ),
              h.p.class("text-xs text-muted-foreground").children(
                "Durable SQLite schedules powered by Effect Cron & Schedule.spaced with timezone awareness and overlap protection.",
              ),
            ),
            h.div.class("flex items-center gap-2").children(
              Button(h, { variant: "outline", size: "sm" })
                .on("click", () => SchedMsg.Refresh())
                .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Refresh"),
              Button(h, { size: "sm" })
                .on("click", () => SchedMsg.ToggleCreateForm())
                .children(Icon(h, PlusIcon, { class: "size-3.5" }), "New Schedule"),
            ),
          ),

          // KPI Strip
          h.div.class("grid grid-cols-2 lg:grid-cols-4 gap-3").children(
            [
              { label: "Total Schedules", value: String(data.schedules.length), tone: "text-foreground" },
              { label: "Active", value: String(activeCount), tone: "text-emerald-400" },
              { label: "Paused", value: String(pausedCount), tone: "text-zinc-400" },
              { label: "Triggered Runs", value: String(totalTriggered), tone: "text-sky-400" },
            ].map((kpi) =>
              Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).key(kpi.label).children(
                CardContent(h, { class: "space-y-1" }).children(
                  h.div.class("text-[11px] uppercase tracking-wider text-muted-foreground").children(kpi.label),
                  h.div.class(cn("text-2xl font-semibold font-mono", kpi.tone)).children(kpi.value),
                ),
              ),
            ),
          ),

          // Standardized Create Schedule Modal
          FormModal(h, {
            open: model.showCreate,
            title: "Create Effect Cron Schedule",
            subtitle: "Standard 5-field cron evaluated with Effect Cron.parse + IANA timezone",
            icon: CalendarDaysIcon,
            dataTestId: "data-create-schedule-modal",
            maxWidthClass: "max-w-2xl",
            onClose: SchedMsg.ToggleCreateForm(),
            body: h.div.class("space-y-4").children(
                  // Presets
                  h.div.class("flex flex-wrap gap-1.5").children(
                    data.presets.map((p) =>
                      h.button
                        .key(p.id)
                        .attr("type", "button")
                        .class(
                          cn(
                            "rounded-md border px-2 py-1 text-[11px] font-mono transition-colors",
                            model.cronExpr === p.cronExpr
                              ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                              : "border-border/70 bg-zinc-900 text-muted-foreground hover:text-foreground",
                          ),
                        )
                        .on("click", () => SchedMsg.CronChanged({ value: p.cronExpr }))
                        .children(`${p.label} (${p.cronExpr})`),
                    ),
                  ),

                  h.div.class("grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3").children(
                    h.div.class("space-y-1").children(
                      h.label.class("text-[11px] text-muted-foreground font-medium").children("Schedule Name"),
                      Input(h, {
                        class: "h-8 text-xs bg-zinc-900",
                        props: { value: model.name },
                        onUpdate: ({ value }) => SchedMsg.NameChanged({ value }),
                      }).attr("placeholder", "e.g. Daily Morning Batch"),
                    ),
                    h.div.class("space-y-1").children(
                      h.label.class("text-[11px] text-muted-foreground font-medium").children("Factory"),
                      NativeSelect(h, {
                        size: "sm",
                        class: "h-8 w-full text-xs font-mono bg-zinc-900",
                        value: selectedFactory,
                        onChange: ({ value }) => SchedMsg.FactoryChanged({ value }),
                      }).children(
                        (factories.length > 0 ? factories : [{ id: "example-editorial", name: "example-editorial" }]).map(
                          (f) => NativeSelectOption(h).key(f.id).attr("value", f.id).children(f.id),
                        ),
                      ),
                    ),
                    h.div.class("space-y-1").children(
                      h.label.class("text-[11px] text-muted-foreground font-medium").children("Intake Queue"),
                      Input(h, {
                        class: "h-8 font-mono text-xs bg-zinc-900",
                        props: { value: model.queueId },
                        onUpdate: ({ value }) => SchedMsg.QueueChanged({ value }),
                      }).attr("placeholder", "default"),
                    ),
                    h.div.class("space-y-1").children(
                      h.label.class("text-[11px] text-muted-foreground font-medium").children("Cron Expression (5-field)"),
                      Input(h, {
                        class: "h-8 font-mono text-xs bg-zinc-900",
                        props: { value: model.cronExpr },
                        onUpdate: ({ value }) => SchedMsg.CronChanged({ value }),
                      }).attr("placeholder", "0 7 * * *"),
                    ),
                    h.div.class("space-y-1").children(
                      h.label.class("text-[11px] text-muted-foreground font-medium").children("Timezone (IANA)"),
                      NativeSelect(h, {
                        size: "sm",
                        class: "h-8 w-full text-xs font-mono bg-zinc-900",
                        value: model.timezone,
                        onChange: ({ value }) => SchedMsg.TimezoneChanged({ value }),
                      }).children(
                        TIMEZONES.map((tz) => NativeSelectOption(h).key(tz).attr("value", tz).children(tz)),
                      ),
                    ),
                    h.div.class("space-y-1").children(
                      h.label.class("text-[11px] text-muted-foreground font-medium").children("Batch Size per Fire"),
                      Input(h, {
                        class: "h-8 font-mono text-xs bg-zinc-900",
                        props: { value: model.batchSize },
                        onUpdate: ({ value }) => SchedMsg.BatchSizeChanged({ value }),
                      }).attr("placeholder", "1"),
                    ),
                  ),

                  ArmPayloadSelector(h, {
                    factoryId: selectedFactory,
                    selectedArmId: model.armId,
                    arms: allArms,
                    payloadFields,
                    builder: model.armBuilder,
                    onSelectArm: (value) => SchedMsg.ArmChanged({ value }),
                    onToggleBuilder: SchedMsg.ToggleArmBuilder(),
                    onSlugInput: (value) => SchedMsg.ArmSlugChanged({ value }),
                    onRoleChange: (role) => SchedMsg.ArmRoleChanged({ role }),
                    onStatusChange: (status) => SchedMsg.ArmStatusChanged({ status }),
                    onFieldChange: (key, value) => SchedMsg.ArmFieldChanged({ key, value }),
                    onCreateArm: SchedMsg.SubmitCreateArm(),
                  }),

                  h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-3").children(
                    h.div.class("space-y-1").children(
                      h.label.class("text-[11px] text-muted-foreground font-medium").children("Overlap Policy"),
                      NativeSelect(h, {
                        size: "sm",
                        class: "h-8 w-full text-xs bg-zinc-900",
                        value: model.overlapPolicy,
                        onChange: ({ value }) =>
                          SchedMsg.OverlapChanged({
                            value:
                              value === "allow" || value === "buffer_one" || value === "cancel_other"
                                ? value
                                : "skip",
                          }),
                      }).children(
                        OVERLAP_POLICIES.map((op) =>
                          NativeSelectOption(h).key(op.value).attr("value", op.value).children(op.label),
                        ),
                      ),
                    ),
                    h.div.class("space-y-1").children(
                      h.div.class("flex items-center justify-between").children(
                        h.label.class("text-[11px] text-muted-foreground font-medium").children("Brief / Template Payload JSON"),
                        !payloadValid ? h.span.class("text-[11px] text-rose-400").children("Invalid JSON") : null,
                      ),
                      Textarea(h, {
                        class: "min-h-[60px] font-mono text-xs bg-zinc-900",
                        props: { value: model.payloadJson },
                        onUpdate: ({ value }) => SchedMsg.PayloadChanged({ value }),
                      }).attr("placeholder", '{"topicSource": "generator"}'),
                    ),
                  ),

                ),
            footer: h.div.class("flex items-center gap-2").children(
              Button(h, { variant: "outline", size: "sm" })
                .on("click", () => SchedMsg.ToggleCreateForm())
                .children("Cancel"),
              Button(h, { size: "sm" })
                .disabled(model.busy || !model.name.trim() || !model.cronExpr.trim() || !payloadValid)
                .on("click", () => SchedMsg.SubmitCreate())
                .children(model.busy ? "Saving..." : "Create Schedule"),
            ),
          }),

          // Schedule List
          data.schedules.length === 0
            ? Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70 border-dashed" }).children(
                CardContent(h, { class: "py-10 text-center space-y-2" }).children(
                  h.div.class("text-sm font-medium text-foreground").children("No workflow schedules configured yet"),
                  h.p.class("text-xs text-muted-foreground max-w-md mx-auto").children(
                    "Create a cron schedule to enqueue factory batches automatically on an Effect Schedule.spaced fiber with overlap protection.",
                  ),
                  Button(h, { size: "sm", class: "mt-2" })
                    .on("click", () => SchedMsg.ToggleCreateForm())
                    .children(Icon(h, PlusIcon, { class: "size-3.5" }), "Create First Schedule"),
                ),
              )
            : h.div.class("space-y-3").children(
                data.schedules.map((sched) => {
                  const lastRunId = sched.last_run_id;
                  return Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).key(sched.id).children(
                    CardContent(h, { class: "space-y-3" }).children(
                      h.div.class("flex flex-wrap items-start justify-between gap-3").children(
                        h.div.class("space-y-1.5 min-w-0").children(
                          h.div.class("flex flex-wrap items-center gap-2").children(
                            Badge(h, { variant: "outline", class: cn("text-[10px] font-mono", statusBadgeTone(sched.status)) }).children(
                              sched.status,
                            ),
                            h.span.class("text-sm font-semibold text-foreground").children(sched.name),
                            Badge(h, { variant: "outline", class: "font-mono text-[10px] text-sky-300 border-sky-500/30 bg-sky-500/10" }).children(
                              `${sched.cron_expr} · ${sched.timezone}`,
                            ),
                            Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(
                              `overlap: ${sched.overlap_policy}`,
                            ),
                            sched.batch_size > 1
                              ? Badge(h, { variant: "secondary", class: "font-mono text-[10px]" }).children(
                                  `batch ${sched.batch_size}`,
                                )
                              : null,
                          ),
                          h.div.class("flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono text-muted-foreground").children(
                            h.span.children(`factory: ${sched.factory_id}`),
                            h.span.children(`queue: ${sched.queue_id}`),
                            h.span.class(sched.arm_id === "auto" ? "text-sky-400" : "text-violet-300").children(
                              sched.arm_id === "auto"
                                ? "arm: auto (Bandit)"
                                : `arm: ${allArms.find((a) => a.id === sched.arm_id)?.slug ?? sched.arm_id}`,
                            ),
                            h.span.children(`runs: ${sched.total_runs} (skipped: ${sched.skipped_runs})`),
                            lastRunId
                              ? h.button
                                  .attr("type", "button")
                                  .class("inline-flex items-center gap-1 text-sky-400 hover:underline")
                                  .on("click", () => SchedMsg.OpenRun({ runId: lastRunId }))
                                  .children(
                                    `last: ${lastRunId}`,
                                    Icon(h, ArrowRightIcon, { class: "size-3" }),
                                  )
                              : h.span.children("last: never"),
                          ),
                        ),
                        h.div.class("flex flex-wrap items-center gap-1.5 shrink-0").children(
                          Button(h, { variant: "outline", size: "xs" })
                            .disabled(model.busy)
                            .on("click", () => SchedMsg.TriggerNow({ scheduleId: sched.id, name: sched.name }))
                            .children(Icon(h, SendIcon, { class: "size-3" }), "Trigger Now"),
                          Button(h, { variant: "outline", size: "xs" })
                            .disabled(model.busy)
                            .on("click", () =>
                              SchedMsg.ToggleStatus({
                                scheduleId: sched.id,
                                nextStatus: sched.status === "active" ? "paused" : "active",
                              }),
                            )
                            .children(sched.status === "active" ? "Pause" : "Resume"),
                          Button(h, { variant: "ghost", size: "icon-xs", class: "text-rose-400 hover:text-rose-300" })
                            .attr("aria-label", `Delete ${sched.name}`)
                            .disabled(model.busy)
                            .on("click", () => SchedMsg.DeleteSchedule({ scheduleId: sched.id, name: sched.name }))
                            .children(Icon(h, Trash2Icon, { class: "size-3.5" })),
                        ),
                      ),

                      // Upcoming Fire Times preview (Effect Cron.next)
                      h.div.class("flex flex-wrap items-center gap-2 pt-1 border-t border-border/50 text-[11px]").children(
                        h.span.class("text-[10px] uppercase tracking-wider text-muted-foreground font-medium").children(
                          "Upcoming Fires",
                        ),
                        sched.status === "paused"
                          ? h.span.class("font-mono text-zinc-500").children("Paused (no upcoming triggers)")
                          : sched.upcomingRuns.map((iso, i) =>
                              Badge(h, {
                                variant: "outline",
                                class: cn(
                                  "font-mono text-[10px]",
                                  i === 0 ? "border-emerald-500/35 text-emerald-300 bg-emerald-500/10" : "text-muted-foreground",
                                ),
                              })
                                .key(iso)
                                .children(i === 0 ? `Next: ${fmtDateTime(iso)}` : fmtDateTime(iso)),
                            ),
                      ),
                    ),
                  );
                }),
              ),

          h.div.class("pt-3 border-t border-border/60").children(
            WebhooksSection(h, { props: {} }),
          ),
        );
      },
    });
  },
});
