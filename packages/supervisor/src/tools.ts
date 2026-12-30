/** What a supervisor's agent can do, defined with standard `effect/ai` `Tool` and `Toolkit`. */
import { StepContext, StepError } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { LanguageModel, Tool, Toolkit } from "effect/ai";
import { type LaunchInput, LookAnswer } from "./launch";
import type { SupervisionHost } from "./supervise";

const COMMAND_MINUTES = 10;
const minutes = Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 60 })));
const Run = Schema.NonEmptyString.annotate({ description: "The id of the run" });
const Path = Schema.NonEmptyString.annotate({ description: "A path in your folder" });
const Files = Schema.Array(Schema.NonEmptyString).annotate({
  description: "Files that an earlier answer listed without a path because they are big, by their names, to fetch them too",
});

const NOT_LOADED = new StepError({
  signature: "change_not_loaded",
  message: "You changed files and have not loaded them since. Call load_change first, or put them back as they were with run_command and load that",
});

const inUse = ({ left, elsewhere }: { readonly left: number; readonly elsewhere: ReadonlyArray<string> }): string =>
  [
    `It is in use. You may load ${left === 0 ? "no more changes" : left === 1 ? "one more change" : `${left} more changes`} for this problem.`,
    ...(elsewhere.length === 0
      ? []
      : [`These workers have the code too, and go on with what they have until somebody brings it up to date there and starts them again: ${elsewhere.join(", ")}. Tell the person.`]),
  ].join(" ");

const LookAtRun = Tool.make("look_at_run", {
  description: "What a run was given, what each of its steps made, what its judge and people said of it, and its files, which are fetched into your folder. It answers with their paths.",
  parameters: Schema.Struct({ run: Run, files: Schema.optionalKey(Files) }),
  success: Schema.Json,
  failure: StepError,
  dependencies: [StepContext],
});

const TellPerson = Tool.make("tell_person", {
  description: "Tell the person who runs the factory something.",
  parameters: Schema.Struct({
    title: Schema.NonEmptyString.annotate({ description: "One short sentence" }),
    detail: Schema.NonEmptyString.annotate({ description: "What is wrong, which runs show it, and what you did or suggest" }),
    needs_them: Schema.Boolean.annotate({ description: "true only when they must decide or do something" }),
  }),
  success: Schema.String,
  failure: StepError,
  dependencies: [StepContext],
});

const StopFactory = Tool.make("stop_factory", {
  description: "Stop the factory: none of its queued runs is begun until it is started again. Runs that are under way go on.",
  parameters: Schema.Struct({ reason: Schema.NonEmptyString.annotate({ description: "What is wrong, in one sentence for the person" }) }),
  success: Schema.String,
  failure: StepError,
  dependencies: [StepContext],
});

const StartFactory = Tool.make("start_factory", {
  description: "Start the factory again that you stopped.",
  success: Schema.String,
  failure: StepError,
  dependencies: [StepContext],
});

const RunCommand = Tool.make("run_command", {
  description: `Run a shell command in your folder. It answers with what the command printed and how it ended. It is stopped after ${COMMAND_MINUTES} minutes unless you say otherwise. Change files with write_file and edit_file, and not with a command: what those change is put back when you are cut off and the code does not load with it.`,
  parameters: Schema.Struct({ command: Schema.NonEmptyString, timeout_minutes: Schema.optionalKey(minutes) }),
  success: Schema.String,
  failure: StepError,
  dependencies: [StepContext],
});

const WriteFile = Tool.make("write_file", {
  description: "Write a whole file: a new one, or in place of what it holds.",
  parameters: Schema.Struct({ path: Path, text: Schema.String }),
  success: Schema.String,
  failure: StepError,
  dependencies: [StepContext],
});

const EditFile = Tool.make("edit_file", {
  description: "Replace one piece of a file. The old text must be in the file exactly once.",
  parameters: Schema.Struct({ path: Path, old_text: Schema.NonEmptyString, new_text: Schema.String }),
  success: Schema.String,
  failure: StepError,
  dependencies: [StepContext],
});

const LoadChange = Tool.make("load_change", {
  description: "Test and check the code as it is in your folder now, and have every run that is taken up from now on carried out with it. When it cannot be used, the code from before stays in use and you are told why.",
  parameters: Schema.Struct({
    changed: Schema.NonEmptyString.annotate({ description: "What you changed and why, in one sentence for the person" }),
    commit: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: "The commit that holds it, where there is one" }),
  }),
  success: Schema.String,
  failure: StepError,
  dependencies: [StepContext],
});

const MakeAgain = Tool.make("make_again", {
  description: "Send a run of this factory back to one of its steps, which is then done again with everything after it. It is carried out also while the factory is stopped. A run that is under way cannot be sent back.",
  parameters: Schema.Struct({
    run: Run,
    from_step: Schema.NonEmptyString.annotate({ description: "The step that went wrong, by its name in look_at_run" }),
    note: Schema.NonEmptyString.annotate({ description: "What is to be different this time. The step is told" }),
  }),
  success: Schema.String,
  failure: StepError,
  dependencies: [StepContext],
});

const TellToolkit = Toolkit.make(LookAtRun, TellPerson);
const StopToolkit = Toolkit.merge(TellToolkit, Toolkit.make(StopFactory, StartFactory));
const FixToolkit = Toolkit.merge(StopToolkit, Toolkit.make(RunCommand, WriteFile, EditFile, LoadChange, MakeAgain));

/** Ask the supervisor agent for one `LookAnswer`, providing the exact `effect/ai` toolkit allowed by `may`. */
export const askWithTools = (
  host: SupervisionHost,
  { may = "fix", test }: LaunchInput["supervisor"],
  prompt: string,
) => {
  // One that may not change the code any more has no tool to load it with.
  const loadedFirst = Effect.suspend(() => (may === "fix" && host.hasUnloaded() ? NOT_LOADED : Effect.void));

  const tellHandlers = {
    look_at_run: ({ run, files = [] }: { readonly run: string; readonly files?: ReadonlyArray<string> | undefined }) => host.lookAtRun(run, files),
    tell_person: ({ title, detail, needs_them: needsThem }: { readonly title: string; readonly detail: string; readonly needs_them: boolean }) =>
      Effect.as(host.tell({ title, detail, needsThem }), "They are told."),
  };
  if (may === "tell") {
    return Effect.flatMap(TellToolkit.toHandlers(tellHandlers), (handlers) =>
      LanguageModel.generateObject({ prompt, schema: LookAnswer, toolkit: TellToolkit }).pipe(
        Effect.map(({ value }) => value),
        Effect.provide(handlers),
      ),
    );
  }

  const stopHandlers = {
    ...tellHandlers,
    stop_factory: ({ reason }: { readonly reason: string }) =>
      Effect.map(host.stop(reason), ({ byPerson }) =>
        byPerson ? "The person had stopped it before you, so only they start it again, and nothing is made again meanwhile." : "It is stopped.",
      ),
    start_factory: () => Effect.as(Effect.andThen(loadedFirst, host.start), "It is started."),
  };
  if (may === "stop") {
    return Effect.flatMap(StopToolkit.toHandlers(stopHandlers), (handlers) =>
      LanguageModel.generateObject({ prompt, schema: LookAnswer, toolkit: StopToolkit }).pipe(
        Effect.map(({ value }) => value),
        Effect.provide(handlers),
      ),
    );
  }

  const fixHandlers = {
    ...stopHandlers,
    run_command: ({ command, timeout_minutes: most = COMMAND_MINUTES }: { readonly command: string; readonly timeout_minutes?: number | undefined }) =>
      host.run(command, most),
    write_file: ({ path, text }: { readonly path: string; readonly text: string }) => Effect.as(host.write(path, text), "It is written."),
    edit_file: ({ path, old_text: before, new_text: after }: { readonly path: string; readonly old_text: string; readonly new_text: string }) =>
      Effect.as(host.edit(path, before, after), "It is changed."),
    load_change: ({ changed, commit }: { readonly changed: string; readonly commit?: string | undefined }) =>
      Effect.map(host.load({ changed, ...(commit === undefined ? {} : { commit }), ...(test === undefined ? {} : { test }) }), inUse),
    make_again: ({ run, from_step: fromStep, note }: { readonly run: string; readonly from_step: string; readonly note: string }) =>
      Effect.as(Effect.andThen(loadedFirst, host.makeAgain({ run, fromStep, note })), "It is queued. End this look with again_in_minutes, and look at it then."),
  };
  return Effect.flatMap(FixToolkit.toHandlers(fixHandlers), (handlers) =>
    LanguageModel.generateObject({ prompt, schema: LookAnswer, toolkit: FixToolkit }).pipe(
      Effect.map(({ value }) => value),
      Effect.provide(handlers),
    ),
  );
};
