import { runCases, type Case } from "./harness.process.test.ts";
import { defers, host, run, usage } from "./tick-tier-fixtures.process.test.ts";

// How the batch tick reads each ledger line before it weighs a tier (R4 of #1853's review): as
// Python's `_decode_lines` does, or it defers where Python may raise RecursionError. Each answered
// case runs the real orch.py on a twin sandbox.
const cases: Case[] = [
  // Python's `json.loads` decides each line: it skips what it cannot decode, reads `NaN`, and raises
  // RecursionError on a line nested far enough, which the reader yields at 200 opening brackets.
  run(
    "a usage line Python cannot decode",
    host({
      "ledger.jsonl": '{"event": "usage", "tier_thread": "t-1", "service_tier": "default"\n',
    }),
  ),
  defers(
    "a line nested 100,000 deep that names no tier",
    host({ "ledger.jsonl": "[".repeat(100_000) + "]".repeat(100_000) + "\n" }),
    "JSON nests too deep to decide Python's RecursionError",
  ),
  run(
    "a standard usage row nested 50 deep",
    host({
      "ledger.jsonl": usage("default").replace(
        '"event"',
        `"x":${"[".repeat(50)}${"]".repeat(50)},"event"`,
      ),
    }),
  ),
  run(
    "a standard usage row with 250 small objects",
    host({
      "ledger.jsonl": usage("default").replace(
        '"event"',
        `"x":[${Array(250).fill("{}").join(",")}],"event"`,
      ),
    }),
  ),
  defers(
    "a fast usage row with NaN",
    host({ "ledger.jsonl": usage("fast").replace('"event"', '"x":NaN,"event"') }),
    "tier runs need Python",
  ),
  defers(
    "a standard usage row nested 300 deep in objects",
    host({
      "ledger.jsonl": usage("default").replace(
        '"event"',
        `"x":${'{"a":'.repeat(300)}0${"}".repeat(300)},"event"`,
      ),
    }),
    "JSON nests too deep to decide Python's RecursionError",
  ),
  run(
    "a standard usage row with an integer past 2**53",
    host({
      "ledger.jsonl": usage("default").replace('"event"', '"tokens":12345678901234567890,"event"'),
    }),
  ),
  run(
    "a standard usage row with NaN",
    host({ "ledger.jsonl": usage("default").replace('"event"', '"x":NaN,"event"') }),
  ),
  run(
    "a list line with NaN around a fast usage row",
    host({
      "ledger.jsonl": '[NaN, {"event": "usage", "tier_thread": "t-1", "service_tier": "fast"}]\n',
    }),
  ),
  // Read as entries, these pairs would spell a fast usage row; Python skips a list.
  run(
    "a list line of pairs that spell a fast usage row",
    host({
      "ledger.jsonl":
        '[["event", "usage"], ["tier_thread", "t-1"], ["service_tier", "fast"], {"event": "usage"}, NaN]\n',
    }),
  ),
];

await runCases(cases);
