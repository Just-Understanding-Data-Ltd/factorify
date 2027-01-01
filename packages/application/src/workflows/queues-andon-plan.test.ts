import { describe, expect, it } from "vitest";
import { parseCsvRows } from "./queues-andon-plan";

describe("parseCsvRows state machine", () => {
  it("parses comma, semicolon, and tab separated rows while preserving quoted fields and doubled quotes", () => {
    expect(parseCsvRows('title,note\n"Hello, ""world""","line 1\nline 2"\n\nSimple,Cell')).toEqual([
      { start: 0, cells: ["title", "note"] },
      { start: 11, cells: ['Hello, "world"', "line 1\nline 2"] },
      { start: 47, cells: ["Simple", "Cell"] },
    ]);

    expect(parseCsvRows("title;amount\nItem 1;12,50\n")).toEqual([
      { start: 0, cells: ["title", "amount"] },
      { start: 13, cells: ["Item 1", "12,50"] },
    ]);

    expect(parseCsvRows("title\tscore\nA\t99")).toEqual([
      { start: 0, cells: ["title", "score"] },
      { start: 12, cells: ["A", "99"] },
    ]);
  });

  it("treats single-column text with no header separator as one cell per line", () => {
    expect(parseCsvRows("topic\nFirst topic\nSecond topic")).toEqual([
      { start: 0, cells: ["topic"] },
      { start: 6, cells: ["First topic"] },
      { start: 18, cells: ["Second topic"] },
    ]);
  });
});
