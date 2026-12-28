// Ledger URLs of other repositories that record a local commit (#617 C1-B4).
import { test } from "node:test";

import {
  absent,
  defers,
  other,
  paths,
  setup,
  WITNESSES,
  ELSEWHERE,
} from "./review-only-fixture.test.ts";

void test("another repository's URL with any local commit defers", (t) => {
  const fx = setup(t);
  for (const { flags } of paths(fx))
    for (const ref of ELSEWHERE)
      for (const key of WITNESSES) {
        const extra = { base: absent, head: absent, [key]: fx.local };
        defers(fx, other(ref, "swarmready", extra), "foreign commit locality", flags);
      }
});
