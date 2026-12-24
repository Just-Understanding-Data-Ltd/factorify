import { FactoryStopSchema } from "@domains/factories/api";
import { AnnotationSchema, ReviewSubjectSchema } from "@factorify/sdk/protocol";
import { SupervisorSchema } from "@factorify/sdk/factory-settings";
import { News } from "@factorify/supervisor/launch";
import { Schema } from "effect";
import { contract, DELETE, READ, SPENDS, WRITE_IDEMPOTENT } from "../../platform/contract";

const FactoryIdInput = Schema.Struct({ factoryId: Schema.String });
const Done = Schema.Struct({ ok: Schema.Literal(true) });

const Launch = Schema.Struct({
  runId: Schema.String.annotate({ description: "The run that it is, which holds the conversation of its looks." }),
  status: Schema.String,
  startedAt: Schema.String,
  /** Null while it is under way. */
  endedAt: Schema.NullOr(Schema.String),
  costMillicents: Schema.Finite,
  looks: Schema.Array(Schema.Struct({ at: Schema.String, found: Schema.String })).annotate({ description: "What came of each of its looks, the first first." }),
});

const Standing = Schema.Struct({
  factoryId: Schema.String,
  settings: Schema.NullOr(SupervisorSchema).annotate({ description: "What the code of the factory says of it. Null when nobody looks after the factory." }),
  isOn: Schema.Boolean.annotate({ description: "False while a person keeps it away." }),
  nextLookAt: Schema.NullOr(Schema.String).annotate({ description: "When it looks next: when its timer is due while it waits between two looks, and otherwise when it is started again, unless it is at work then. Null while it is off or was never seen." }),
  notStarted: Schema.NullOr(Schema.String).annotate({ description: "Why it was not started when it was last due. Null when it was." }),
  doing: Schema.NullOr(Schema.String).annotate({ description: "What it is doing or waits for, in a sentence. Null while it is away." }),
  isEnding: Schema.Boolean.annotate({ description: "Whether a person has ended it and its worker has yet to stop." }),
  stopped: Schema.NullOr(FactoryStopSchema).annotate({ description: "The stop that the factory is in. Null while its runs start." }),
  launches: Schema.Array(Launch).annotate({ description: "The last 20 times that it was started, the newest first." }),
});

export const getSupervisor = contract({
  id: "supervisors.get",
  summary: "Read how the supervisor of a factory stands: its settings, what it is doing or when it looks next, and what it found and did before.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories/:factoryId/supervisor" },
  input: FactoryIdInput,
  output: Standing,
});

export const lookNow = contract({
  id: "supervisors.lookNow",
  summary: "Have the supervisor of a factory look now, also when nothing is new, and tell it something if you like.",
  details: "One that is away is started, also while it is turned off, and one that waits between two looks goes on at once. One in the middle of a look hears of it right after. It also gets all its tries again for the problem at hand. Its next look by itself stays where it was.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/supervisor/look" },
  input: Schema.Struct({
    ...FactoryIdInput.fields,
    message: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(4000)))).annotate({ description: "What you want to tell it or have it do. It takes this as your word." }),
  }),
  output: Standing,
  effects: SPENDS,
});

export const endLaunch = contract({
  id: "supervisors.stop",
  summary: "End what the supervisor of a factory is doing, whatever that is. It comes back after its usual time and is told that you ended it.",
  details: "From then on the control plane refuses everything it still tries. A factory that it had stopped stays stopped. To keep it away, turn it off with supervisors.turn. To stop the factory, use factories.stop.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/supervisor/stop" },
  input: Schema.Struct({ ...FactoryIdInput.fields, reason: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(2000)))).annotate({ description: "It is told this." }) }),
  output: Standing,
  effects: DELETE,
});

export const turnSupervisor = contract({
  id: "supervisors.turn",
  summary: "Turn the supervisor of a factory off, which also ends what it is doing, or on again.",
  details: "The choice outlasts restarts and new code. While it is off it only comes when you ask for a look. Turned on, it looks at once if there is something new.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/factories/:factoryId/supervisor" },
  input: Schema.Struct({ ...FactoryIdInput.fields, on: Schema.Boolean }),
  output: Standing,
  effects: { ...WRITE_IDEMPOTENT, spends: true },
});

/** The launch that a worker carries out, which names the factory that all of the following is about. */
const Claimed = Schema.Struct({ workerId: Schema.String, runId: Schema.String, attempt: Schema.Finite });
const REFUSED = { 409: "The worker does not hold this launch, a person has ended it, or how the factory stands does not allow it" };
const said = (most: number) => Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(most)));

/** What a worker does for a supervisor, by the last part of its path. */
const http = <const P extends string>(does: P) => ({ method: "POST", path: `/v1/workers/:workerId/supervision/${does}`, otherStatuses: REFUSED }) as const;

export const readNews = contract({
  id: "supervisors.news",
  summary: "Read what is new of the factory that a launch looks after, since its supervisor's last look that came to its end.",
  auth: "worker-bearer",
  http: http("news"),
  input: Claimed,
  output: News,
  effects: READ,
});

const SeenFile = Schema.Struct({
  ...ReviewSubjectSchema.fields.files.value.fields,
  uri: Schema.NullOr(Schema.String).annotate({ description: "Where it was published, by which the worker fetches it." }),
  isMain: Schema.Boolean.annotate({ description: "Whether it is what a reviewer sees first." }),
});

export const readRun = contract({
  id: "supervisors.readRun",
  summary: "Read a run of the factory that a launch looks after: its input, steps, scores and files, and what people said of it.",
  auth: "worker-bearer",
  http: http("read-run"),
  input: Schema.Struct({ ...Claimed.fields, run: Schema.String }),
  output: Schema.Struct({
    run: ReviewSubjectSchema.fields.run,
    waitsAt: Schema.NullOr(Schema.String).annotate({ description: "The review that it waits at." }),
    steps: ReviewSubjectSchema.fields.steps,
    files: Schema.Array(SeenFile),
    said: Schema.Array(AnnotationSchema),
  }),
  effects: READ,
});

export const stopSupervised = contract({
  id: "supervisors.stopFactory",
  summary: "Stop the factory that a launch looks after, as its supervisor.",
  details: "`byPerson` says that a person had stopped it before, so that it stays theirs to start.",
  auth: "worker-bearer",
  http: http("stop-factory"),
  input: Schema.Struct({ ...Claimed.fields, reason: said(2000) }),
  output: Schema.Struct({ ok: Schema.Literal(true), byPerson: Schema.Boolean }),
  effects: WRITE_IDEMPOTENT,
});

export const startSupervised = contract({
  id: "supervisors.startFactory",
  summary: "Start the factory again that its supervisor stopped.",
  details: "Refused when a person stopped it, and, when its code was changed meanwhile, until a run that was made again since has come out well.",
  auth: "worker-bearer",
  http: http("start-factory"),
  input: Claimed,
  output: Done,
  effects: WRITE_IDEMPOTENT,
});

export const recordChange = contract({
  id: "supervisors.recordChange",
  summary: "Count a change of the factory's code that its supervisor is about to use, and read how many more it may use for this problem.",
  details: "Refused once `tries` are used up. The same `changeId` counts once.",
  auth: "worker-bearer",
  http: http("record-change"),
  input: Schema.Struct({ ...Claimed.fields, changeId: Schema.NonEmptyString, changed: said(4000), commit: Schema.optional(said(200)) }),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    left: Schema.Int,
    elsewhere: Schema.Array(Schema.String).annotate({ description: "Other online workers that have the code of the factory. They go on with what they have until it is brought up to date there and they are started again." }),
  }),
  effects: WRITE_IDEMPOTENT,
});

export const makeRunAgain = contract({
  id: "supervisors.makeAgain",
  summary: "Send one run of the factory back to a step, which is done again with all that follows, also while its supervisor keeps the factory stopped.",
  details: "One at a time. Refused for a run that a person found good, or whose result is published, and while a person has stopped the factory.",
  auth: "worker-bearer",
  http: http("make-again"),
  input: Schema.Struct({ ...Claimed.fields, run: Schema.String, fromStep: Schema.NonEmptyString, note: said(4000) }),
  output: Done,
  effects: SPENDS,
});

export const tellPerson = contract({
  id: "supervisors.tell",
  summary: "Put a message of a supervisor into the list of notifications.",
  auth: "worker-bearer",
  http: http("tell"),
  input: Schema.Struct({ ...Claimed.fields, title: said(200), detail: said(8000), needsThem: Schema.Boolean }),
  output: Done,
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [getSupervisor, lookNow, endLaunch, turnSupervisor, readNews, readRun, stopSupervised, startSupervised, recordChange, makeRunAgain, tellPerson] as const;
