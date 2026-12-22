/**
 * The folder a thread works in. T3 Code runs threads only in the folders of its projects, so each run's
 * workspace is one. Those of runs whose workspace has been removed since are removed from T3 as well.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Effect, Option, Schema, Semaphore } from "effect";
import type { Mcp } from "./mcp";
import { T3Error } from "./server";

const Project = Schema.Struct({ id: Schema.String, workspaceRoot: Schema.String });
const ProjectPage = Schema.Struct({ projects: Schema.Array(Project), nextCursor: Schema.NullOr(Schema.Int) });
const decodeProject = Schema.decodeUnknownOption(Schema.fromJsonString(Project));

const onDisk = <A>(use: () => A) =>
  Effect.try({ try: use, catch: (cause) => new T3Error({ kind: "refused", message: `Could not prepare the folder for T3 Code: ${String(cause)}` }) });

/** One file for each project that Factorify made, so that workers never overwrite each other's. */
const folderOf = (records: string): string => join(records, "projects");

const remember = (records: string, project: typeof Project.Type) =>
  onDisk(() => {
    mkdirSync(folderOf(records), { recursive: true });
    writeFileSync(join(folderOf(records), `${createHash("sha256").update(project.id).digest("hex")}.json`), JSON.stringify(project));
  });

/** Remove the projects whose folder is gone. T3 deletes their threads with them and nothing on disk. */
const removeOld = (mcp: Mcp, records: string) =>
  Effect.gen(function* () {
    const folder = folderOf(records);
    const files = yield* onDisk(() => (existsSync(folder) ? readdirSync(folder).map((name) => join(folder, name)) : []));
    for (const file of files) {
      const project = Option.getOrUndefined(decodeProject(yield* onDisk(() => readFileSync(file, "utf8"))));
      if (project !== undefined && existsSync(project.workspaceRoot)) continue;
      if (project !== undefined) {
        yield* mcp.call("t3_project_delete", { projectId: project.id, force: true }, Schema.Json).pipe(
          // One that T3 no longer has is as good as removed.
          Effect.catchIf(({ kind }) => kind === "refused", () => Effect.void),
        );
      }
      yield* onDisk(() => rmSync(file, { force: true }));
    }
  });

const findProject = (mcp: Mcp, folder: string) =>
  Effect.gen(function* () {
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: typeof ProjectPage.Type = yield* mcp.call("t3_project_list", { cursor, limit: 100 }, ProjectPage);
      const found = page.projects.find(({ workspaceRoot }) => workspaceRoot === folder);
      if (found) return found.id;
      cursor = page.nextCursor;
    }
    return undefined;
  });

const choosing = Semaphore.makeUnsafe(1);

/** T3's project for a run's workspace, made when there is none. */
export const projectFor = (mcp: Mcp, records: string, workspacePath: string): Effect.Effect<string, T3Error> =>
  choosing.withPermits(1)(
    Effect.gen(function* () {
      yield* Effect.ignore(removeOld(mcp, records));
      const folder = yield* onDisk(() => realpathSync(workspacePath));
      return yield* mcp.call("t3_project_create", { title: `Factorify ${basename(folder)}`, workspaceRoot: folder }, Project).pipe(
        Effect.tap((made) => remember(records, { id: made.id, workspaceRoot: folder })),
        Effect.map(({ id }) => id),
        // Refused when the folder has one already, from an earlier step of the run.
        Effect.catchIf(
          ({ kind }) => kind === "refused",
          (refused) => Effect.flatMap(findProject(mcp, folder), (id) => (id === undefined ? Effect.fail(refused) : Effect.succeed(id))),
        ),
      );
    }),
  );
