import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { lines, NOW, receipt, ref, runCases, type Case } from "./verdict-harness.process.test.ts";

// Observations that leave a setting unstated: orch.py records the dispatch as unverified.
const full = {
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "high" }],
  childRunId: "run-1",
};

const seen = (
  name: string,
  body: Record<string, unknown>,
  over: Partial<Case> = {},
  harness = "t3",
  extra: string[] = [],
): Case => ({
  name,
  args: [
    "--ref",
    ref,
    "--selection",
    "sel-1",
    "--now",
    NOW,
    "--harness",
    harness,
    "--observed",
    "seen.json",
    ...extra,
  ],
  ledger: lines(receipt()),
  prepare: (repo) => writeFileSync(join(repo.work, "seen.json"), JSON.stringify(body)),
  ...over,
});

const { model, options, providerInstanceId, ...rest } = full;
const unstated = { ...rest, providerInstanceId };

await runCases([
  seen("an effort under another option key is missing", {
    ...full,
    options: [{ id: "reasoningEffort", value: "high" }],
  }),
  seen("no model", { ...rest, providerInstanceId, options }),
  seen("a null model", { ...full, model: null }),
  seen("a blank model and an unverified effort", {
    ...full,
    model: "  ",
    options: [{ id: "effort", value: "Unverified" }],
  }),
  seen("neither model nor effort, with a worker", { ...unstated, childThreadId: "thread-1" }),
  seen("an unknown effort beside an executed model", {
    ...full,
    options: [{ id: "effort", value: " unknown " }],
    executedModel: "claude-opus-5-5",
  }),
  seen("no effort beside an executed model carrying the receipt's", {
    ...full,
    options: [],
    executedModel: "claude-opus-5-5-high",
  }),
  seen("no provider", { ...rest, model, options }),
  seen("no provider and no settings", { childRunId: "run-1" }),
  seen("no provider with the default tier", {
    ...rest,
    model,
    options: [...options, { id: "serviceTier", value: "default" }],
  }),
  seen("a resumed worker with no effort", { ...full, options: [] }, {}, "t3", ["--resumed"]),
  seen(
    "an implementer with no effort",
    { ...full, options: [] },
    {
      ledger: lines(receipt({ role: "implementer" })),
    },
  ),
  seen(
    "another harness with no model or effort",
    { provider: "claude", run: "run-1" },
    {},
    "codex",
    ["--worker-run", "run-1"],
  ),
  seen(
    "no provider with another standard tier defers",
    { ...rest, model, options, serviceTier: "auto" },
    {
      defers: true,
    },
  ),
  seen(
    "a placeholder provider defers",
    { ...full, providerInstanceId: "unknown" },
    { defers: true },
  ),
]);
