import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import type { BanditArmRow, FactoryPayloadField } from "@wb/domain/types";
import { parseJsonSafe } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { PlusIcon, SparklesIcon, XIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

export { serializeTypedDraftToJson } from "@wb/domain/typed-draft";

const META_KEYS = new Set(["role", "version", "configHash", "windowSize", "minShareFloor", "createdBy"]);

const parseArmConfigEntries = (configJson: string): ReadonlyArray<readonly [string, string]> =>
  Object.entries(parseJsonSafe(Schema.JsonObject, configJson, {})).flatMap(([k, v]) =>
    META_KEYS.has(k) || v === null || v === "" || v === "default" ? [] : [[k, typeof v === "object" ? JSON.stringify(v) : String(v)] as const],
  );

export const formatArmOptionLabel = (arm: BanditArmRow): string => {
  const entries = parseArmConfigEntries(arm.config_json).slice(0, 3);
  const cfgSummary = entries.map(([k, v]) => `${k}=${v}`).join(", ");
  const alpha = 1 + Math.max(0, arm.reward_sum ?? 0);
  const beta = 1 + Math.max(0, (arm.trials ?? 0) - (arm.reward_sum ?? 0));
  const rate = arm.ci95 ? arm.ci95.mean : alpha / Math.max(1, alpha + beta);
  const hitRate = (arm.trials ?? 0) > 0 ? `${Math.round(rate * 100)}% hit (${arm.trials})` : "new";
  return cfgSummary ? `${arm.slug} · ${cfgSummary} [${hitRate}]` : `${arm.slug} [${hitRate}]`;
};

export const buildInitialDraftValues = (
  fields: ReadonlyArray<FactoryPayloadField>,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const f of fields) {
    out[f.key] = f.defaultValue !== undefined ? String(f.defaultValue) : f.type === "boolean" ? "false" : "";
  }
  return out;
};

export const ArmBuilderStateSchema = Schema.Struct({
  open: Schema.Boolean,
  slug: Schema.String,
  role: Schema.Literals(["baseline", "gepa", "mipro", "explore", "custom"]),
  status: Schema.Literals(["active", "candidate"]),
  values: Schema.Record(Schema.String, Schema.String),
  creating: Schema.Boolean,
});
export type ArmBuilderState = typeof ArmBuilderStateSchema.Type;

export const initialArmBuilderState: ArmBuilderState = {
  open: false,
  slug: "",
  role: "explore",
  status: "active",
  values: {},
  creating: false,
};

export const ArmPayloadSelector = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly factoryId: string;
    readonly selectedArmId: string;
    readonly arms: ReadonlyArray<BanditArmRow>;
    readonly payloadFields: ReadonlyArray<FactoryPayloadField>;
    readonly builder: ArmBuilderState;
    readonly onSelectArm: (armId: string) => Msg;
    readonly onToggleBuilder: Msg;
    readonly onSlugInput: (value: string) => Msg;
    readonly onRoleChange: (role: "baseline" | "gepa" | "mipro" | "explore" | "custom") => Msg;
    readonly onStatusChange: (status: "active" | "candidate") => Msg;
    readonly onFieldChange: (key: string, value: string) => Msg;
    readonly onCreateArm: Msg;
  },
) => {
  const factoryArms = opts.arms.filter((a) => a.factory_id === opts.factoryId && a.status !== "retired");
  const activeCount = factoryArms.filter((a) => a.status === "active").length;
  const selectedArm = factoryArms.find((a) => a.id === opts.selectedArmId) ?? null;
  const selectedEntries = selectedArm ? parseArmConfigEntries(selectedArm.config_json) : [];

  return h.div.class("space-y-2.5").children(
    // Arm selection dropdown + Create New Arm button
    h.div.class("space-y-1").children(
      h.div.class("flex items-center justify-between gap-2").children(
        h.label.class("text-[11px] text-muted-foreground font-medium").children("Bandit Arm Selection"),
        h.button
          .attr("type", "button")
          .class("inline-flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300 font-medium")
          .on("click", () => opts.onToggleBuilder)
          .children(
            Icon(h, opts.builder.open ? XIcon : PlusIcon, { class: "size-3" }),
            opts.builder.open ? "Close Arm Builder" : "New Arm from Typed Payload",
          ),
      ),
      NativeSelect(h, {
        size: "sm",
        class: "h-8 w-full text-xs font-mono bg-zinc-900",
        value: opts.selectedArmId,
        onChange: ({ value }) => opts.onSelectArm(value),
      }).children(
        NativeSelectOption(h)
          .key("auto")
          .attr("value", "auto")
          .children(`auto · Thompson Sampling Bandit (${activeCount} active arm${activeCount === 1 ? "" : "s"})`),
        factoryArms.map((arm) =>
          NativeSelectOption(h)
            .key(arm.id)
            .attr("value", arm.id)
            .children(formatArmOptionLabel(arm)),
        ),
      ),
    ),

    // Live Preview of Selected Arm's Typed Payload (or Auto Bandit info)
    opts.selectedArmId === "auto"
      ? h.div.class("flex items-center gap-1.5 text-[11px] text-sky-300/90 bg-sky-500/10 border border-sky-500/25 rounded-md px-2.5 py-1.5").children(
          Icon(h, SparklesIcon, { class: "size-3.5 shrink-0" }),
          h.span.children(
            activeCount > 0
              ? `Each run draws an active arm via Thompson Sampling across ${activeCount} competing workflow arm${activeCount === 1 ? "" : "s"}.`
              : "No active arms yet for this factory. Create a typed payload arm below or runs will fall back to default.",
          ),
        )
      : selectedArm
        ? h.div.class("flex flex-wrap items-center gap-1.5 text-[11px] bg-zinc-900/80 border border-border/60 rounded-md px-2.5 py-1.5").children(
            h.span.class("text-[10px] uppercase tracking-wider text-muted-foreground mr-1").children("Arm Payload"),
            selectedEntries.length > 0
              ? selectedEntries.map(([k, v]) =>
                  Badge(h, { variant: "outline", class: "font-mono text-[10px] text-zinc-200 border-border/80" })
                    .key(k)
                    .children(`${k}=${v}`),
                )
              : h.span.class("font-mono text-muted-foreground").children("default config"),
          )
        : null,

    // Inline Typed Payload -> Create New Arm Builder
    opts.builder.open
      ? h.div.class("rounded-lg border border-sky-500/35 bg-zinc-900/70 p-3 space-y-3").children(
          h.div.class("flex items-center justify-between gap-2").children(
            h.div.class("space-y-0.5").children(
              h.div.class("text-xs font-semibold text-foreground").children("Create New Bandit Arm from Typed Inputs"),
              h.div.class("text-[11px] text-muted-foreground").children(
                `Values below are typed for "${opts.factoryId}", hashed into configHash, and saved as a version-frozen arm.`,
              ),
            ),
          ),

          // Arm Metadata Row
          h.div.class("grid grid-cols-1 sm:grid-cols-3 gap-2.5").children(
            h.div.class("space-y-1").children(
              h.label.class("text-[10px] uppercase tracking-wider text-muted-foreground").children("Arm Slug"),
              Input(h, {
                class: "h-7 font-mono text-xs bg-zinc-950",
                props: { value: opts.builder.slug },
                onUpdate: ({ value }) => opts.onSlugInput(value),
              }).attr("placeholder", "e.g. claude-bold-v2"),
            ),
            h.div.class("space-y-1").children(
              h.label.class("text-[10px] uppercase tracking-wider text-muted-foreground").children("Bandit Role"),
              NativeSelect(h, {
                size: "sm",
                class: "h-7 w-full text-xs font-mono bg-zinc-950",
                value: opts.builder.role,
                onChange: ({ value }) =>
                  opts.onRoleChange(
                    value === "baseline" || value === "gepa" || value === "mipro" || value === "custom"
                      ? value
                      : "explore",
                  ),
              }).children(
                (["explore", "baseline", "gepa", "mipro", "custom"] as const).map((r) =>
                  NativeSelectOption(h).key(r).attr("value", r).children(r),
                ),
              ),
            ),
            h.div.class("space-y-1").children(
              h.label.class("text-[10px] uppercase tracking-wider text-muted-foreground").children("Initial Status"),
              NativeSelect(h, {
                size: "sm",
                class: "h-7 w-full text-xs font-mono bg-zinc-950",
                value: opts.builder.status,
                onChange: ({ value }) => opts.onStatusChange(value === "candidate" ? "candidate" : "active"),
              }).children(
                NativeSelectOption(h).key("active").attr("value", "active").children("active (live in bandit)"),
                NativeSelectOption(h).key("candidate").attr("value", "candidate").children("candidate (staged)"),
              ),
            ),
          ),

          // Typed Payload Inputs Grid
          h.div.class("grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-1 border-t border-border/50").children(
            opts.payloadFields.map((field) => {
              const currentVal =
                opts.builder.values[field.key] ??
                (field.defaultValue !== undefined ? String(field.defaultValue) : "");

              const [firstOption] = field.options ?? [];
              if (field.type === "enum" && field.options && firstOption !== undefined) {
                return h.div.key(field.key).class("space-y-1").children(
                  h.label.class("text-[11px] text-muted-foreground font-medium").children(field.label),
                  NativeSelect(h, {
                    size: "sm",
                    class: "h-7 w-full text-xs font-mono bg-zinc-950",
                    value: currentVal || firstOption,
                    onChange: ({ value }) => opts.onFieldChange(field.key, value),
                  }).children(
                    field.options.map((opt) =>
                      NativeSelectOption(h).key(opt).attr("value", opt).children(opt),
                    ),
                  ),
                );
              }

              if (field.type === "boolean") {
                const checked = currentVal === "true";
                return h.label
                  .key(field.key)
                  .class("flex items-center gap-2 rounded-md border border-border/60 bg-zinc-950 px-2.5 py-1.5 text-xs text-foreground cursor-pointer self-end h-7")
                  .children(
                    h.input
                      .attrs({ type: "checkbox" })
                      .prop("checked", checked)
                      .class("accent-sky-500 rounded")
                      .on("change", () => opts.onFieldChange(field.key, checked ? "false" : "true")),
                    h.span.class("truncate text-[11px]").children(field.label),
                  );
              }

              return h.div.key(field.key).class("space-y-1").children(
                h.label.class("text-[11px] text-muted-foreground font-medium").children(field.label),
                Input(h, {
                  class: cn("h-7 text-xs font-mono bg-zinc-950"),
                  props: { value: currentVal },
                  onUpdate: ({ value }) => opts.onFieldChange(field.key, value),
                }).attrs({
                  type: field.type === "number" ? "number" : "text",
                  step: field.type === "number" ? "any" : "",
                  placeholder: field.description ?? field.key,
                }),
              );
            }),
          ),

          h.div.class("flex items-center justify-end gap-2 pt-1").children(
            Button(h, { variant: "outline", size: "xs" })
              .on("click", () => opts.onToggleBuilder)
              .children("Cancel"),
            Button(h, { size: "xs" })
              .disabled(opts.builder.creating || opts.builder.slug.trim().length === 0)
              .on("click", () => opts.onCreateArm)
              .children(
                Icon(h, PlusIcon, { class: "size-3" }),
                opts.builder.creating ? "Creating Arm..." : "Create Arm & Select",
              ),
          ),
        )
      : null,
  );
};
