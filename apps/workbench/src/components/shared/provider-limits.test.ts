import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { beforeEach, describe, it, vi } from "vitest";
import type { ProviderCredentialView } from "../../lib/types";
import { limitsLeft, WEEKLY } from "../../testing/fixtures";
import { ProviderLimits } from "./provider-limits";

const { attr, text } = Locator;
const { role } = HtmlLocator;
const meter = (name: string) => role("meter", { name });
const limitOf = (name: string) => Locator.make(`the limit ${name}`, (root) => Locator.all(root, Locator.tag("li")).filter((item) => Locator.textOf(item).startsWith(name)));

/** A Wednesday. */
const NOW = Date.parse("2026-12-23T12:00:00Z");
beforeEach(() => void vi.stubEnv("TZ", "UTC"));

const show = (remaining: ProviderCredentialView["remaining"], now: number | null = NOW) =>
  HtmlScene.start(
    Html.component({ name: "Limits", props: Schema.Struct({}), model: Schema.Struct({}), message: UiSchema.TaggedEnum({ None: {} }) }).make({
      init: () => ({}),
      update: ($) => $,
      view: (h) => h.div.children(ProviderLimits(h, { displayName: "Claude Code", ...(remaining === undefined ? {} : { remaining }) }, now)),
    }),
    {},
  );

describe("what is left of the limits of an agent", () => {
  const weekly = { ...WEEKLY, remainingPct: 24.4, resetsAt: "2026-12-26T12:00:00Z" };
  const short = { name: "5 hours", periodMinutes: 300, remainingPct: 80, resetsAt: "2026-12-23T16:30:00Z" };

  it("is a bar for each limit, with how much and when it starts again", () => {
    show(limitsLeft([short, weekly]))
      .expect(limitOf("5 hours")).toHaveText(/80% left.*Starts again today at 16:30$/)
      .expect(limitOf("Weekly")).toHaveText(/24% left.*Starts again Saturday at 12:00$/)
      .expect(meter("Claude Code: Weekly")).toHaveAttribute("aria-valuetext", "24% left");
  });

  it("names the models that alone use a limit up", () => {
    show(limitsLeft([{ ...weekly, models: { label: "Opus", words: ["opus"] } }, { ...short, models: { label: "Claude and GPT", words: ["claude", "gpt"] } }]))
      .expect(limitOf("Opus, weekly")).toHaveText(/24% left/)
      .expect(limitOf("Claude and GPT, 5 hours")).toHaveText(/80% left/);
  });

  it("marks how much would be left now if it were used evenly", () => {
    show(limitsLeft([weekly])).expect(attr("title", "Used evenly, 43% would be left now")).toExist().expect(attr("data-used-evenly")).toHaveStyle({ left: "42.86%" });
    // Nobody knows for one that says no time, or whose time has just come.
    for (const resetsAt of [undefined, "2026-12-23T11:59:59Z"]) {
      show(limitsLeft([{ ...WEEKLY, remainingPct: 100, ...(resetsAt === undefined ? {} : { resetsAt }) }])).expect(limitOf("Weekly")).toHaveText(/100% left/).expect(attr("data-used-evenly")).toBeAbsent();
    }
  });

  it("says 0 only of one that is used up", () => {
    show(limitsLeft([{ ...weekly, remainingPct: 0 }])).expect(limitOf("Weekly")).toHaveText(/Used up/);
    show(limitsLeft([{ ...weekly, remainingPct: 0.4 }])).expect(limitOf("Weekly")).toHaveText(/1% left/);
  });

  it("says when it was told, if that is too long ago to go by", () => {
    show(limitsLeft([weekly])).expect(text("Last heard of")).toBeAbsent();
    show(limitsLeft([weekly], { reportedAt: "2026-12-23T09:00:00Z", isCurrent: false })).expect(text("Last heard of 3 hours ago")).toExist();
  });

  it("gives days and times in full until the page knows what time it is", () => {
    show(limitsLeft([weekly], { reportedAt: "2026-12-22T09:00:00Z", isCurrent: false }), null)
      .expect(limitOf("Weekly")).toHaveText(/Starts again .*26/)
      .expect(text("Last heard of")).toHaveText(/22/);
  });

  it("is nothing for an agent that has none, or of which nobody has told", () => {
    for (const remaining of [null, undefined, limitsLeft([])]) show(remaining).expect(role("list")).toBeAbsent();
  });
});
