import { HtmlScene } from "effect/ui/html/testing";
import { expect, it } from "vitest";
import { QueuePage } from "../features/queues/queue-page";
import { AnnotationsPage } from "../features/review/annotations-page";
import { WorkflowsPage } from "../features/runs/workflows-page";

it("the lists are searched for the words, without the spaces around them", () => {
  const spaced = { q: " moon " };
  const pages = [HtmlScene.start(QueuePage, spaced), HtmlScene.start(WorkflowsPage, spaced), HtmlScene.start(AnnotationsPage, spaced)];
  for (const { queryInfo } of pages) expect(queryInfo.map(({ args }) => args)).toContainEqual(expect.objectContaining({ search: "moon" }));
});
