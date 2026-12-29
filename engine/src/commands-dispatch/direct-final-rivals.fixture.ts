import assert from "node:assert/strict";

import { pythonRegex } from "../parity/regex.ts";
import { argv, RIVAL, seed } from "./direct-final-harness.process.test.ts";
import { identity, lines, round, rounds } from "./verdict-harness.process.test.ts";

// The turns, rows and Python-written claims the `direct-final-rivals*.process.test.ts` files share.

export const action = (text: string): RegExp => pythonRegex(`^action: ${text}`, "mu");
export const capCommand = action("run orch\\.py --harness t3 review-round --cap ");
export const observedTurn = {
  provider: "claude",
  model: "claude-opus-5-5",
  service_tier: "default",
};
export const shadow = round({ repo: "other", ref: "#12", ref_identity: undefined });
export const complete = { "--effort": "high" };
export const history = rounds(3);
const claim = { status: 0, events: ["review-cap", "dispatch-check"] };
export const otherClaim = seed(argv({ "--worker-run": RIVAL }), claim);
export const sameClaim = seed(argv(), claim);
// Another reviewer turn's verified check of the pull request, recorded before the cap.
export const earlier = seed(argv({ ...complete, "--worker-run": RIVAL }).slice(0, -1), {
  status: 0,
  events: ["dispatch-check"],
  ledger: lines(...history.slice(0, 2)),
});
assert.ok(earlier.rows.includes(`"run_id":"${RIVAL}"`), earlier.rows);
export const decided = (...rows: Record<string, unknown>[]): string => lines(...history, ...rows);
export const otherPull = { ...identity, item_id: "13" };
export const usedTurn = history.map((row, at) => (at === 2 ? { ...row, run_id: "run-1" } : row));
