import { describe, expect, it } from "vitest";
import type { AgentStreamItemRow } from "../../lib/types";
import { called, did, ran, thought } from "../../testing/conversation";
import { detailOf, stepOf, summaryOf, type WorkState } from "./agent-work";

const told = (item: AgentStreamItemRow, state: WorkState = "done") => stepOf(item, state).line;
const path = "/home/user/work/notes/tides.md";

describe("a step of an agent", () => {
  it("says what was done in a line of plain words", () => {
    expect(told(ran("pnpm test", 1, 2))).toBe("Ran pnpm test");
    expect(told(called("Read", { file_path: path }, 1, 2))).toBe("Read tides.md");
    expect(told(called("Edit", { file_path: path, old_string: "a", new_string: "b" }, 1, 2))).toBe("Edited tides.md");
    expect(told(called("Grep", { pattern: "spring tide" }, 1, 2))).toBe("Searched for spring tide");
    expect(told(called("WebSearch", { query: "tide tables" }, 1, 2))).toBe("Searched the web for tide tables");
    expect(told(called("WebFetch", { url: "https://www.example.com/tides/?day=1" }, 1, 2))).toBe("Opened example.com/tides");
    expect(told(called("Task", { description: "Find the sources", prompt: "Look for them" }, 1, 2))).toBe("Asked another agent: Find the sources");
  });

  it("names a tool that was lent to the agent as it is called, and whose it is", () => {
    expect(told(called("find_customer", { name: "Ada" }, 1, 2))).toBe("Used find_customer");
    expect(told(called("mcp__crm__find_customer", { name: "Ada" }, 1, 2))).toBe("Used find_customer from crm");
    // What its name sounds like says nothing of what it does.
    expect(told(called("mcp__shop__edit_order", {}, 1, 2, { item_type: "file_change" }))).toBe("Used edit_order from shop");
  });

  it("says that it goes on, failed or was stopped", () => {
    const inEachState = (item: AgentStreamItemRow) => (["live", "failed", "stopped"] as const).map((state) => told(item, state));
    expect(inEachState(ran("pnpm test", 1, 2))).toEqual(["Running pnpm test", "Failed pnpm test", "Stopped pnpm test"]);
    expect(inEachState(called("Read", { file_path: path }, 1, 2))).toEqual(["Reading tides.md", "Could not read tides.md", "Stopped reading tides.md"]);
  });

  it("leaves out of a command what is not the command", () => {
    expect(told(ran("/bin/zsh -lc 'pnpm test --run'", 1, 2))).toBe("Ran pnpm test --run");
    expect(told(ran('cd "/home/user/my work" && pnpm test', 1, 2))).toBe("Ran pnpm test");
    expect(told(ran("cat > a.txt <<'END'\none\ntwo\nEND", 1, 2))).toBe("Ran cat > a.txt <<'END'");
  });

  it("takes the words of an agent that names no tool", () => {
    const untold = { payload_json: "{}" };
    expect(told(did("mcp_tool_call", 1, 2, { title: "Looked up `tide`", ...untold }))).toBe("Looked up tide");
    expect(told(did("command_execution", 1, 2, { title: "`pnpm test`", ...untold }))).toBe("Ran pnpm test");
    expect(told(did("file_change", 1, 2, { title: "Edit file", payload_json: JSON.stringify({ filePath: path }) }))).toBe("Edited tides.md");
    // The least there is to say.
    expect(told(did("command_execution", 1, 2))).toBe("Ran a command");
    expect(told(did("file_change", 1, 2))).toBe("Edited a file");
    expect(told(did("web_search", 1, 2))).toBe("Searched the web");
    expect(told(did("mcp_tool_call", 1, 2))).toBe("Used a tool");
  });

  it("gives the newest heading of a thought, or else how it begins", () => {
    expect(told(thought("**Reading the notes**\n\nThey say little.\n\n**Checking `tides.md`**\n\nIt may be there.", 1, 2))).toBe("Checking tides.md");
    expect(told(thought("The *notes* say little. I need more.", 1, 2))).toBe("The notes say little.");
    expect(told(thought("", 1, null), "live")).toBe("Thinking");
    expect(told(thought("", 1, 2))).toBe("Thought");
  });

  it("counts the lines that an edit changed", () => {
    const changed = (tool: string, input: object) => stepOf(called(tool, { file_path: path, ...input }, 1, 2), "done").changed;
    expect(changed("Edit", { old_string: "one\ntwo\nthree", new_string: "one\n2\n2.5\nthree" })).toEqual({ added: 2, removed: 1 });
    expect(changed("Write", { content: "one\ntwo\n" })).toEqual({ added: 2, removed: 0 });
    expect(changed("Read", {})).toBeNull();
  });

  it("says how long a call took, once it has ended", () => {
    expect(stepOf(ran("pnpm test", 1, 3.5), "done").ms).toBe(2500);
    expect(stepOf(ran("pnpm test", 1, null), "live").ms).toBeNull();
    // It was told of once and never again, so nobody knows.
    expect(stepOf(ran("pnpm test", 1, 1), "done").ms).toBeNull();
    expect(stepOf(did("mcp_tool_call", 1, 1, { duration_ms: 40 }), "done").ms).toBe(40);
  });
});

describe("what came of a step", () => {
  it("shows a command with what it printed", () => {
    expect(detailOf(ran("cd /home/user && pnpm test", 1, 2, "2 passed"))).toEqual({ kind: "command", command: "cd /home/user && pnpm test", output: "2 passed" });
  });

  it("shows what a tool was given, each part by its name, and what it answered", () => {
    expect(detailOf(called("find_customer", { name: "Ada", limit: 2, tags: ["new"] }, 1, 2, "Found her"))).toEqual({
      kind: "call",
      given: [{ name: "name", value: "Ada" }, { name: "limit", value: "2" }, { name: "tags", value: '["new"]' }],
      output: "Found her",
    });
  });

  it("shows an edit as the lines that went and came, between those that stayed", () => {
    expect(detailOf(called("Edit", { file_path: path, old_string: "one\ntwo\nthree", new_string: "one\n2\nthree" }, 1, 2, "The file was updated"))).toEqual({
      kind: "change",
      path,
      lines: [{ sign: " ", text: "one" }, { sign: "-", text: "two" }, { sign: "+", text: "2" }, { sign: " ", text: "three" }],
      output: "The file was updated",
    });
    const several = detailOf(called("MultiEdit", { file_path: path, edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "" }] }, 1, 2));
    expect(several).toMatchObject({ lines: [{ sign: "-", text: "a" }, { sign: "+", text: "b" }, { sign: "-", text: "c" }] });
  });

  // Claude's steps once held what was asked where the answer goes now, and no answer.
  it("reads a step from before the answers of tools were kept, and knows of no answer", () => {
    const old = called("Read", {}, 1, null, { detail_text: JSON.stringify({ file_path: path }, null, 2), payload_json: JSON.stringify({ tool: "Read", filePath: path }) });
    expect(told(old)).toBe("Read tides.md");
    expect(detailOf(old)).toEqual({ kind: "call", given: [{ name: "file_path", value: path }], output: null });
    const command = ran("pnpm test", 1, null, '{\n  "command": "pnpm test"\n}\n\nCut short: the attempt ended first.', { payload_json: JSON.stringify({ tool: "Bash", command: "pnpm test" }) });
    expect(detailOf(command)).toEqual({ kind: "command", command: "pnpm test", output: null });
  });

  it("leaves out the note that a step was cut short, which its line says", () => {
    expect(detailOf(ran("pnpm test", 1, 2, "1 passed\n\nCut short: the turn ended first."))).toMatchObject({ output: "1 passed" });
    expect(detailOf(ran("pnpm test", 1, 2, "Cut short: the attempt ended first."))).toMatchObject({ output: "" });
  });
});

describe("several steps in one line", () => {
  const steps = (...items: ReadonlyArray<AgentStreamItemRow>) => summaryOf(items.map((item) => stepOf(item, "done")));
  const read = (name: string) => called("Read", { file_path: `/work/${name}` }, 1, 2);

  it("counts what was done", () => {
    expect(steps(ran("pnpm test", 1, 2), ran("pnpm build", 3, 4))).toBe("Ran 2 commands");
    // A file that was read twice is one file.
    expect(steps(read("a.md"), read("b.md"), read("a.md"))).toBe("Read 2 files");
    expect(steps(called("find_customer", {}, 1, 2), called("find_customer", {}, 3, 4))).toBe("Used find_customer 2 times");
    expect(steps(called("find_customer", {}, 1, 2), called("add_note", {}, 3, 4))).toBe("Used 2 tools");
  });

  it("names the two kinds that say most, in the order they came, and counts the rest", () => {
    const edit = called("Edit", { file_path: path, old_string: "a", new_string: "b" }, 1, 2);
    expect(steps(read("a.md"), ran("pnpm test", 1, 2))).toBe("Read 1 file and ran 1 command");
    expect(steps(called("Grep", { pattern: "tide" }, 1, 2), read("a.md"), ran("pnpm test", 1, 2), edit)).toBe("Ran 1 command, edited 1 file, and took 2 other steps");
  });

  it("counts thoughts only when there is nothing else", () => {
    expect(steps(thought("Hm.", 1, 2), ran("pnpm test", 3, 4))).toBe("Ran 1 command");
    expect(steps(thought("Hm.", 1, 2), thought("So.", 3, 4))).toBe("Thought 2 times");
  });
});
