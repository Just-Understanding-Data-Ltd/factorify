/**
 * The program that looks at the disk for a clean-up, and removes what a plan names. The worker starts it with a request
 * as JSON on its input, and reads one answer as JSON from its output. It runs apart from the worker, so that a disk
 * that hangs stops this program, which the worker then ends, and never the worker. Node runs it as it is.
 */
import { readFileSync } from "node:fs";
import { Result, Schema } from "effect";
import { lookAtDisk, removePlaces } from "./disk.ts";
import { type InspectAnswer, InspectRequest } from "./inspect-protocol.ts";
import { openFilesNow } from "./open-files.ts";
import { lookAtWorktrees, removeWorktrees } from "./worktrees.ts";

const decodeRequest = Schema.decodeUnknownResult(Schema.fromJsonString(InspectRequest));

/** What the program answers a request with. */
export const answer = (request: InspectRequest): InspectAnswer => {
  const inventory = openFilesNow(request.workerPid);
  switch (request.command) {
    case "disk-look":
      return { ok: true, diskLooked: lookAtDisk(request, inventory) };
    case "disk-remove":
      return { ok: true, removed: removePlaces(request, inventory) };
    case "worktrees-look":
      return { ok: true, worktreesLooked: lookAtWorktrees(request, inventory) };
    case "worktrees-remove":
      return { ok: true, removed: removeWorktrees(request, inventory) };
  }
};

const said = (): InspectAnswer => {
  const decoded = decodeRequest(readFileSync(0, "utf8"));
  if (Result.isFailure(decoded)) return { ok: false, message: `The request does not fit: ${decoded.failure.message}` };
  try {
    return answer(decoded.success);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "It stopped for no reason given" };
  }
};

process.stdout.write(JSON.stringify(said()));
