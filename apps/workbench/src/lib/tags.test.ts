import { describe, expect, it } from "vitest";
import * as QueryTags from "./tags";

describe("refresh scopes", () => {
  // "all" left out the providers, schedules, webhooks, benchmarks and factories lists, so their
  // Refresh and Retry buttons, the provider sign-in poll and their live events did nothing.
  it("refreshes every cached query for the all scope", () => {
    const all = QueryTags.tagsForRefreshScope("all");
    const tags = Object.entries(QueryTags).filter(([name]) => name.endsWith("Tag"));
    expect(tags.length).toBeGreaterThan(10);
    for (const [name, tag] of tags) {
      expect(all, name).toContain(tag);
    }
  });
});
