import { describe, expect, it } from "vitest";
import { pagesBefore, turnPage } from "./table-url-state";

describe("the pages of a list that is read by cursor", () => {
  it("are turned one by one, and back the way they came", () => {
    const second = turnPage([], undefined, "c2");
    expect(second).toEqual({ history: [""], cursor: "c2" });
    const third = turnPage(second.history, second.cursor, "c3");
    expect(third).toEqual({ history: ["", "c2"], cursor: "c3" });
    expect(turnPage(third.history, third.cursor, null)).toEqual({ history: [""], cursor: "c2" });
  });

  it("are told by the address, which the browser's own buttons change without a word", () => {
    const cameBy = ["", "c2"];
    expect(pagesBefore(cameBy, "c3")).toEqual(["", "c2"]);
    expect(pagesBefore(cameBy, "c2")).toEqual([""]);
    expect(pagesBefore(cameBy, undefined)).toEqual([]);
    expect(turnPage(cameBy, undefined, "c2")).toEqual({ history: [""], cursor: "c2" });
  });
});
