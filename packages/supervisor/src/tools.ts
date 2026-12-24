/** What a supervisor's agent can do, each a function of the machine that has the factory's code. */
import { StepError, Tool } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import type { LaunchInput } from "./launch";
import type { SupervisionHost } from "./supervise";

const COMMAND_MINUTES = 10;
const minutes = Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 60 })));
const Run = Schema.NonEmptyString.annotate({ description: "The id of the run" });
const Path = Schema.NonEmptyString.annotate({ description: "A path in your folder" });
const Files = Schema.Array(Schema.NonEmptyString).annotate({ description: "Files that an earlier answer listed without a path because they are big, by their names, to fetch them too" });

const NOT_LOADED = new StepError({ signature: "change_not_loaded", message: "You changed files that are not in use yet. Call load_change first, or put them back as they were with run_command and load that" });

const inUse = ({ left, elsewhere }: { readonly left: number; readonly elsewhere: ReadonlyArray<string> }): string =>
  [
    `It is in use. You may load ${left === 0 ? "no more changes" : left === 1 ? "one more change" : `${left} more changes`} for this problem.`,
    ...(elsewhere.length === 0 ? [] : [`These workers have the code too, and go on with what they have until somebody brings it up to date there and starts them again: ${elsewhere.join(", ")}. Tell the person.`]),
  ].join(" ");

/**
 * The machines whose agent has changed files since it last loaded them, for as long as their worker runs: when it is
 * started again, it loads what is there. Changes that an agent made with a command are not seen here.
 */
const unloaded = new WeakSet<SupervisionHost>();

/** The tools for one look, by how far its settings let it go. */
export const toolsFor = (host: SupervisionHost, { may = "fix", test }: LaunchInput["supervisor"]): ReadonlyArray<Tool> => {
  const changes = <A>(done: A) => Effect.sync(() => {
    unloaded.add(host);
    return done;
  });
  const loadedFirst = Effect.suspend(() => (unloaded.has(host) ? NOT_LOADED : Effect.void));

  const tell = [
    Tool("look_at_run", {
      description: "What a run was given, what each of its steps made, what its judge and people said of it, and its files, which are fetched into your folder. It answers with their paths.",
      input: Schema.Struct({ run: Run, files: Schema.optionalKey(Files) }),
      output: Schema.Json,
      run: ({ run, files = [] }) => host.lookAtRun(run, files),
    }),
    Tool("tell_person", {
      description: "Tell the person who runs the factory something.",
      input: Schema.Struct({
        title: Schema.NonEmptyString.annotate({ description: "One short sentence" }),
        detail: Schema.NonEmptyString.annotate({ description: "What is wrong, which runs show it, and what you did or suggest" }),
        needs_them: Schema.Boolean.annotate({ description: "true only when they must decide or do something" }),
      }),
      run: ({ title, detail, needs_them: needsThem }) => Effect.as(host.tell({ title, detail, needsThem }), "They are told."),
    }),
  ];
  if (may === "tell") return [...tell, ...host.tools];

  const stop = [
    ...tell,
    Tool("stop_factory", {
      description: "Stop the factory: none of its queued runs is begun until it is started again. Runs that are under way go on.",
      input: Schema.Struct({ reason: Schema.NonEmptyString.annotate({ description: "What is wrong, in one sentence for the person" }) }),
      run: ({ reason }) => Effect.map(host.stop(reason), ({ byPerson }) => (byPerson ? "The person had stopped it before you, so only they start it again, and nothing is made again meanwhile." : "It is stopped.")),
    }),
    Tool("start_factory", {
      description: "Start the factory again that you stopped.",
      input: Schema.Struct({}),
      run: () => Effect.as(Effect.andThen(loadedFirst, host.start), "It is started."),
    }),
  ];
  if (may === "stop") return [...stop, ...host.tools];

  return [
    ...stop,
    Tool("run_command", {
      description: `Run a shell command in your folder. It answers with what the command printed and how it ended. It is stopped after ${COMMAND_MINUTES} minutes unless you say otherwise.`,
      input: Schema.Struct({ command: Schema.NonEmptyString, timeout_minutes: Schema.optionalKey(minutes) }),
      run: ({ command, timeout_minutes: most = COMMAND_MINUTES }) => host.run(command, most),
    }),
    Tool("write_file", {
      description: "Write a whole file: a new one, or in place of what it holds.",
      input: Schema.Struct({ path: Path, text: Schema.String }),
      run: ({ path, text }) => Effect.flatMap(host.write(path, text), () => changes("It is written.")),
    }),
    Tool("edit_file", {
      description: "Replace one piece of a file. The old text must be in the file exactly once.",
      input: Schema.Struct({ path: Path, old_text: Schema.NonEmptyString, new_text: Schema.String }),
      run: ({ path, old_text: before, new_text: after }) => Effect.flatMap(host.edit(path, before, after), () => changes("It is changed.")),
    }),
    Tool("load_change", {
      description: "Test and check the code as it is in your folder now, and have every run that is taken up from now on carried out with it. When it cannot be used, the code from before stays in use and you are told why.",
      input: Schema.Struct({
        changed: Schema.NonEmptyString.annotate({ description: "What you changed and why, in one sentence for the person" }),
        commit: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: "The commit that holds it, where there is one" }),
      }),
      run: (change) =>
        Effect.map(host.load({ ...change, ...(test === undefined ? {} : { test }) }), (loaded) => {
          unloaded.delete(host);
          return inUse(loaded);
        }),
    }),
    Tool("make_again", {
      description: "Send a run of this factory back to one of its steps, which is then done again with everything after it. It is carried out also while the factory is stopped. A run that is under way cannot be sent back.",
      input: Schema.Struct({
        run: Run,
        from_step: Schema.NonEmptyString.annotate({ description: "The step that went wrong, by its name in look_at_run" }),
        note: Schema.NonEmptyString.annotate({ description: "What is to be different this time. The step is told" }),
      }),
      run: ({ run, from_step: fromStep, note }) =>
        Effect.as(Effect.andThen(loadedFirst, host.makeAgain({ run, fromStep, note })), "It is queued. End this look with again_in_minutes, and look at it then."),
    }),
    ...host.tools,
  ];
};
