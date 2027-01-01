import { nativeWorker } from "./native-keyed-worker.ts";
import { env } from "./rpc-key-fixture.ts";

Object.assign(env, { NODE_OPTIONS: nativeWorker });
export * from "./rpc-key-fixture.ts";
