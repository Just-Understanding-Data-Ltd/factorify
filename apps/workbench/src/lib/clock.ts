import { Clock, type Duration, Stream } from "effect";
import { Subscription } from "effect/ui";

/** Tells a page what time it is: as soon as it is up, and then this often. */
export const clock = <Msg>(name: string, every: Duration.Input, told: (now: number) => Msg) =>
  Subscription.make(name, Stream.tick(every).pipe(Stream.mapEffect(() => Clock.currentTimeMillis), Stream.map(told)));
