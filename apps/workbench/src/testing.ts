/** What the scene tests look for and compare with; their data is in testing/fixtures.ts. */
import { Command, UiSchema } from "effect/ui";
import { HtmlLocator } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

export const button = (name: string | RegExp) => HtmlLocator.role("button", { name });

/** The first select that offers this choice. */
export const choice = (value: string) =>
  Locator.make(`the select that offers ${value}`, (root) =>
    Locator.all(root, Locator.tag("select")).filter((select) => Locator.all(select, Locator.attr("value", value)).length > 0).slice(0, 1),
  );

export const Answered = UiSchema.TaggedEnum({ Answered: {} });
const answered = () => Answered.Answered();
/** Makes a command one that a scene can look for: it compares only what was asked, not what the answer turns into. */
export const anyAnswer = Command.match({ onSuccess: answered, onFailure: answered });
