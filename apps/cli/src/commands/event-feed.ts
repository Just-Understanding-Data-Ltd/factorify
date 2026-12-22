/** What happens on the control plane, each event once and in order: as it happens, and from the event log what nobody was there to hear. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Option, Schedule, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import type { ControlPlane } from "../control-plane";
import { type CommandFailure, refuse } from "./command";

/** The control plane writes at least every 20 s. When it is silent for longer than this it is gone, though the connection looks open. */
const SILENCE = "60 seconds";
const RETRY_EVERY = "2 seconds";
/** Events given out are known by their id, so that none is given out twice. */
const REMEMBERED = 10_000;

const Name = Schema.NullOr(Schema.String);

/** An event under the names it has in `GET /v1/events/schema`. */
export interface PlaneEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly actor: string;
  readonly runId: string | null;
  readonly factoryId: string | null;
  readonly queueId: string | null;
  readonly stageId: string | null;
  readonly workerId: string | null;
  readonly payload: Schema.JsonObject;
}

const LogPage = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      event_id: Schema.String,
      event_type: Schema.String,
      occurred_at: Schema.String,
      actor: Schema.String,
      run_id: Name,
      factory_id: Name,
      queue_id: Name,
      stage_id: Name,
      worker_id: Name,
      payload_json: Schema.fromJsonString(Schema.JsonObject),
    }),
  ),
  nextCursor: Name,
});

const fromLog = (row: (typeof LogPage.Type)["events"][number]): PlaneEvent => ({
  eventId: row.event_id,
  eventType: row.event_type,
  occurredAt: row.occurred_at,
  actor: row.actor,
  runId: row.run_id,
  factoryId: row.factory_id,
  queueId: row.queue_id,
  stageId: row.stage_id,
  workerId: row.worker_id,
  payload: row.payload_json,
});

/** What the live events carry beside an event's own payload. */
const Envelope = Schema.Struct({ eventId: Schema.String, actor: Schema.String, runId: Name, factoryId: Name, queueId: Name, stageId: Name, workerId: Name });
const NOT_PAYLOAD: ReadonlySet<string> = new Set([...Object.keys(Envelope.fields), "schemaVersion", "source"]);
const decodeLive = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ type: Schema.String, timestamp: Schema.String, payload: Schema.JsonObject })));
const decodeEnvelope = Schema.decodeUnknownOption(Envelope);

/** A live event that the log holds too. The others only tell the workbench to look again. */
const fromLive = (data: string): Option.Option<PlaneEvent> =>
  Option.flatMap(decodeLive(data), ({ type, timestamp, payload }) =>
    Option.map(decodeEnvelope(payload), (envelope) => ({
      ...envelope,
      eventType: type,
      occurredAt: timestamp,
      payload: Object.fromEntries(Object.entries(payload).filter(([name]) => !NOT_PAYLOAD.has(name))),
    })),
  );

export const makeEventFeed = (plane: ControlPlane, { types, runId }: { readonly types: ReadonlyArray<string>; readonly runId?: string }) => {
  const given = new Set<string>();
  const isNew = ({ eventId }: PlaneEvent): boolean => !given.has(eventId);

  /** Newest first, as the log pages. */
  const page = (cursor?: string) =>
    plane
      .ask(
        cp.events.eventLog,
        { eventType: types.join(","), limit: "200", ...(runId === undefined ? {} : { runId }), ...(cursor === undefined ? {} : { cursor }) },
        LogPage,
      )
      .pipe(Effect.map(({ value }) => ({ events: value.events.map(fromLog), next: value.nextCursor ?? undefined })));

  /** These in the order they happened, given out from now on. */
  const give = (events: ReadonlyArray<PlaneEvent>): ReadonlyArray<PlaneEvent> => {
    const inOrder = [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || types.indexOf(a.eventType) - types.indexOf(b.eventType));
    for (const { eventId } of inOrder) given.add(eventId);
    for (const eventId of given) {
      if (given.size <= REMEMBERED) break;
      given.delete(eventId);
    }
    return inOrder;
  };

  /** What the log holds and was not given out: all of it, or back to what was. */
  const missed = Effect.gen(function* () {
    const found: Array<PlaneEvent> = [];
    let cursor: string | undefined;
    do {
      const { events, next } = yield* page(cursor);
      const news = events.filter(isNew);
      found.push(...news);
      cursor = news.length === events.length ? next : undefined;
    } while (cursor !== undefined);
    return give(found);
  });

  /** Why it does not answer, as it was last said. */
  let away: string | undefined;

  return {
    missed,
    /** Leave out what happened until now. */
    passOver: Effect.map(page(), ({ events }) => void give(events)),

    /**
     * Listen until one of these answers, however often the control plane goes away. `listening` runs each time that it can be
     * heard: from then on nothing is left out, so what `missed` gives then is all there was before.
     */
    listen: <A>(on: {
      readonly listening: Effect.Effect<Option.Option<A>, CommandFailure>;
      readonly happened: (event: PlaneEvent) => Effect.Effect<Option.Option<A>, CommandFailure>;
      readonly say: (line: string) => void;
    }): Effect.Effect<A, CommandFailure> =>
      Stream.unwrap(Effect.map(plane.liveEvents, (body) => Stream.fromReadableStream({ evaluate: () => body, onError: () => plane.silent("it hung up") }))).pipe(
        Stream.timeoutOrElse({ duration: SILENCE, orElse: () => Stream.fail(plane.silent("it said nothing for a minute")) }),
        Stream.decodeText(),
        Stream.pipeThroughChannel(Sse.decode()),
        Stream.catchTags({ Retry: () => Stream.empty, SseError: ({ message }) => Stream.fail(refuse(message)) }),
        Stream.mapEffect(({ event: name, data }) => {
          if (name === "connected") {
            if (away !== undefined) on.say("The control plane is back.");
            away = undefined;
            return on.listening;
          }
          const event = Option.filter(fromLive(data), (it) => types.includes(it.eventType) && (runId === undefined || it.runId === runId) && isNew(it));
          if (Option.isNone(event)) return Effect.succeedNone;
          give([event.value]);
          return on.happened(event.value);
        }),
        Stream.filter(Option.isSome),
        Stream.runHead,
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(plane.silent("it hung up")), onSome: ({ value }) => Effect.succeed(value) })),
        Effect.tapError(({ message, code }) =>
          Effect.sync(() => {
            const why = code === "transport" ? "The control plane does not answer. Trying again until it does." : `${message} Trying again.`;
            if (why !== away) on.say(why);
            away = why;
          }),
        ),
        Effect.retry(Schedule.spaced(RETRY_EVERY)),
      ),
  };
};
