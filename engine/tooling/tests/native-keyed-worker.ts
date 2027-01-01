// Exercise the dormant implementation in the native receipt, lock and durability
// suites. The public transport tests use the shipped guard, without this mock.
import { mock } from "node:test";

import { keyedGuard } from "../../src/rpc-keyed-guard.ts";

export const nativeWorker = "--import=" + import.meta.url;
mock.method(keyedGuard, "enabled", () => false);
