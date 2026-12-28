// Ledger URLs of other GitHub repositories (#617 C1-B4).
import { test } from "node:test";

import {
  absent,
  defers,
  deferredOrPython,
  other,
  paths,
  setup,
  ELSEWHERE,
  staysNative,
} from "./review-only-fixture.test.ts";

const EVENTS = ["implementation", "review-round", "complete", "review-cap", "dispatch-check"];

staysNative(ELSEWHERE.slice(2));

void test("another repository's PR URL with a local base defers for every event", (t) => {
  const fx = setup(t);
  const ref = "https://github.com/other/swarmready/pull/17";
  for (const { flags } of paths(fx))
    for (const event of EVENTS) {
      const extra = { event, base: fx.base, head: absent };
      defers(fx, other(ref, "swarmready", extra), "foreign commit locality", flags);
      // An abbreviated witness cannot be proved absent: delegate, or answer exactly as Python.
      const short = { event, base: fx.base.slice(0, 12), head: absent };
      deferredOrPython(fx, [other(ref, "swarmready", short), fx.clean], flags);
    }
});
