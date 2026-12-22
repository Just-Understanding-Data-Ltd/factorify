import { Decision, ReviewEvents } from "@factorify/sdk/review";
import { reviewProps } from "@factorify/sdk/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { ArticleReview } from "./example-editorial";

const button = (name: string) => HtmlLocator.role("button", { name });
const research = { name: "research", kind: "step", value: { facts: ["Water is lazy"] }, error: null, score: null, blockers: null, criteria: [] } as const;
const waits = reviewProps({ show: "Rivers bend because water is lazy.", steps: [research], review: { steps: ["draft-1"], sendsBackTo: "draft-1" } });

describe("the page an article is reviewed on", () => {
  it("shows the draft and the facts it was written from", () => {
    HtmlScene.start(ArticleReview, waits)
      .expect(Locator.text("Rivers bend because water is lazy.")).toExist()
      .expect(Locator.text("Water is lazy")).toExist();
  });

  it("answers with its score and its faults", () => {
    const back = ReviewEvents.SentBack({ to: "draft-1", data: { clarity: 2, faults: ["filler"] } });
    HtmlScene.start(ArticleReview, waits)
      .click(button("2")).click(button("filler")).click(button("too long")).click(button("too long"))
      .expect(button("filler")).toHaveAttribute("aria-pressed", "true")
      .childEmit(Decision, back).emitted(back);
  });
});
