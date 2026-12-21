import { Effect } from "effect";
import {
  DevRuntime,
  LocalRuntimeLive,
  runSupervisedMain,
} from "@tx-agent-kit/local-runtime";

runSupervisedMain(
  LocalRuntimeLive,
  Effect.gen(function* () {
    const dev = yield* DevRuntime;
    yield* dev.startDevRuntime();
  }),
);
