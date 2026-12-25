import {
  assets,
  flags,
  lines,
  receipt,
  runCases,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const handedOff = { _AO_HANDED_OFF: "1" };
const rungReceipt = (rung: string, over: Fields = {}): Fields =>
  receipt({
    rung,
    candidates: [rung],
    score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
    ...over,
  });
const withEmergency = (value: string): Record<string, string> => ({
  "assets.yaml": assets.replace("[codex:*]", value),
});

const cases: Case[] = [
  {
    name: "max effort rung approved by model@max",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    files: withEmergency("[claude-opus-5-5@max]"),
    env: handedOff,
  },
  {
    name: "max effort rung approved by provider wildcard",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    files: withEmergency("[claude:*]"),
    env: handedOff,
  },
  {
    name: "max effort rung approved by scoped when map",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    files: withEmergency(
      "\n    - target: claude-opus-5-5@max\n      when:\n        role: [reviewer]",
    ),
    env: handedOff,
  },
  {
    name: "max effort rung approved by whole model target",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    files: withEmergency("[claude-opus-5-5]"),
    env: handedOff,
  },
  {
    name: "ultra effort rung approved by model@ultra",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@ultra")),
    args: flags({ "--effort": "ultra" }),
    files: withEmergency("[claude-opus-5-5@ultra]"),
    env: handedOff,
  },
  {
    name: "none effort rung requires no emergency approval",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@none")),
    args: flags({ "--effort": "none" }),
    env: handedOff,
  },
  {
    name: "emergency-cost model at max effort approved by provider wildcard",
    ledger: lines(rungReceipt("claude:claude-fable-5-2@max")),
    args: flags({ "--model": "claude-fable-5-2", "--effort": "max" }),
    files: withEmergency("[claude:*]"),
    env: handedOff,
  },
  {
    name: "max effort rung without emergency approval defers",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    defers: true,
    refused: true,
    env: handedOff,
  },
  {
    name: "max effort rung with mismatched role in when defers",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    files: withEmergency(
      "\n    - target: claude-opus-5-5@max\n      when:\n        role: [implementer]",
    ),
    defers: true,
    refused: true,
    env: handedOff,
  },
  {
    name: "max effort rung with invalid choice inside when list defers",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    files: withEmergency(
      "\n    - target: claude-opus-5-5@max\n      when:\n        role: [reviewer, bogus]",
    ),
    defers: true,
    refused: true,
    env: handedOff,
  },
  {
    name: "max effort rung with timed until grant defers",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    files: withEmergency(
      '\n    - target: claude-opus-5-5@max\n      until: "2099-01-01T00:00:00+00:00"',
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "emergency-cost model at max effort with only model@max grant defers",
    ledger: lines(rungReceipt("claude:claude-fable-5-2@max")),
    args: flags({ "--model": "claude-fable-5-2", "--effort": "max" }),
    files: withEmergency("[claude-fable-5-2@max]"),
    defers: true,
    refused: true,
    env: handedOff,
  },
  {
    name: "max effort rung with only ultra effort grant defers",
    ledger: lines(rungReceipt("claude:claude-opus-5-5@max")),
    args: flags({ "--effort": "max" }),
    files: withEmergency("[claude-opus-5-5@ultra]"),
    defers: true,
    refused: true,
    env: handedOff,
  },
];

await runCases(cases);
