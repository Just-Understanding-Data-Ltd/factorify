/** Stands in for Claude Code as its vendor's SDK starts it: it introduces itself, tells its limits when asked, takes one prompt, answers it and ends. */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SDKControlResponse, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as Schema from "effect/Schema";
import { args, folder, note, noteStart, startStubbornHelper, written } from "./fake-record.ts";
import { withToolAnswer } from "./fake-tools.ts";

const decodeAnswer = Schema.decodeSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));
const decodeInput = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("control_request"), request_id: Schema.String, request: Schema.Struct({ subtype: Schema.String }) }),
      Schema.Struct({
        type: Schema.Literal("user" satisfies SDKUserMessage["type"]),
        message: Schema.Struct({ content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })) }),
      }),
    ]),
  ),
);

const end = (exitCode: number) => {
  process.exitCode = exitCode;
  process.stdin.destroy();
};

/** Have the test's own script answer. It decides when to stop, also when it is told to. */
const runScript = (prompt: string) => {
  process.on("SIGTERM", () => undefined);
  const script = spawn("/bin/sh", [join(folder, "script"), ...args], { stdio: ["pipe", "inherit", "inherit"] });
  script.stdin.on("error", () => undefined);
  script.stdin.end(prompt);
  script.on("exit", (code) => end(code ?? 143));
};

const printLines = async (lines: string) => {
  const hangs = written("hangs") !== undefined;
  if (hangs) startStubbornHelper();
  process.stdout.write(await withToolAnswer(lines));
  process.stderr.write(written("stderr") ?? "");
  const exitCode = Number(written("exitCode"));
  if (hangs) setInterval(() => undefined, 1_000);
  // After a result it is ready for another prompt, until it hears that there is none.
  else if (exitCode !== 0 || !lines.includes('{"type":"result"')) end(exitCode);
};

const receive = (line: string) => {
  note("seen", `${line}\n`);
  const input = decodeInput(line);
  if (input.type === "user") {
    const lines = written("lines");
    return lines === undefined ? runScript(input.message.content.map(({ text }) => text).join("")) : void printLines(lines);
  }
  const { request_id, request } = input;
  const isUsage = request.subtype === "get_usage";
  const answer = written(isUsage ? "usage" : "introduction");
  if (answer === undefined && !isUsage) return undefined;
  const response =
    answer === undefined
      ? ({ subtype: "error", request_id, error: `Unsupported control request subtype: ${request.subtype}` } as const)
      : ({ subtype: "success", request_id, response: decodeAnswer(answer) } as const);
  return process.stdout.write(`${JSON.stringify({ type: "control_response", response } satisfies SDKControlResponse)}\n`);
};

if (args[0] === "auth") process.exitCode = 1;
else {
  noteStart();
  createInterface({ input: process.stdin }).on("line", receive);
}
