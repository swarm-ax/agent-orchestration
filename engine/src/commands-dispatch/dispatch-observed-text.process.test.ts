import { flags, runCases, type Case } from "./verdict-harness.process.test.ts";

// Every string of a T3 observation, with the text Python's `str.strip` and `str.isprintable` treat
// differently: the engine answers as `orch.py` does, or defers.
const TAB = "\t";
const fromFile = flags({
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--service-tier": null,
  "--worker-run": null,
  "--observed": "../home/observed.json",
});
const expected = [
  "--ref",
  "item-7",
  "--expected",
  "claude:claude-opus-5-5@high",
  "--now",
  "2026-03-02T12:00:00+00:00",
  "--observed",
  "../home/observed.json",
];
const forms = {
  "a receipt": fromFile,
  "--expected": expected,
  "--expected with its turn": [...expected, "--worker-run", "run-1"],
};

const effort = (value: string, id = "effort"): object => ({ options: [{ id, value }] });
const run = {
  childRunId: "run-1",
  childThreadId: "worker-1",
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  ...effort("high"),
};

/** Observations Python answers without a `mismatch`, so the engine does too. */
const answered: Record<string, object> = {
  "a plain run": run,
  "a provider with a trailing tab": { ...run, providerInstanceId: `claude${TAB}` },
  "a provider inside spaces and separators": { ...run, providerInstanceId: " \x1cclaude\n " },
  "an instance ID with a tab": { ...run, providerInstanceId: "", instanceId: `claude${TAB}` },
  "a bare provider with a tab": { ...run, providerInstanceId: null, provider: `claude${TAB}` },
  "a model with a tab": { ...run, model: `claude-opus-5-5${TAB}` },
  "a model inside spaces": { ...run, model: " claude-opus-5-5 " },
  "an effort with a tab": { ...run, ...effort(`high${TAB}`) },
  "an effort inside spaces": { ...run, ...effort(" high ") },
  "an option ID with a tab": { ...run, ...effort("high", `effort${TAB}`) },
  "an executed model with a tab": { ...run, executedModel: `claude-opus-5-5${TAB}` },
  "a service tier with a tab": { ...run, serviceTier: `default${TAB}` },
};

/** Observations the engine defers: those Python finds different record a gate. */
const deferred: Record<string, object> = {
  // The engine leaves an empty ID to Python.
  "a blank provider": { ...run, providerInstanceId: `${TAB} ` },
  "another provider": { ...run, providerInstanceId: "other" },
  "another provider with a tab": { ...run, providerInstanceId: `other${TAB}` },
  "another instance ID with a tab": { ...run, providerInstanceId: "", instanceId: `other${TAB}` },
  "another bare provider with a tab": {
    ...run,
    providerInstanceId: null,
    provider: `other${TAB}`,
  },
};

const runId = { "a run ID with a tab": { ...run, childRunId: `run-1${TAB}` } };
const threadId = { "a thread ID with a tab": { ...run, childThreadId: `worker-1${TAB}` } };
const ids = { ...runId, ...threadId };
type Form = keyof typeof forms;
const every = Object.keys(forms) as Form[];

const cases = (table: Record<string, object>, defers: boolean, only = every): Case[] =>
  only.flatMap((form) =>
    Object.entries(table).map(([name, observed]) => ({
      name: `${form}: ${name}`,
      args: forms[form],
      files: { "observed.json": JSON.stringify(observed) },
      ...(form === "a receipt" ? {} : { ledger: "" }),
      ...(defers ? { defers } : {}),
    })),
  );

await runCases([
  ...cases(answered, false),
  ...cases(deferred, true),
  // A receipt binds both IDs; `--expected` reads the run only beside `--worker-run`.
  ...cases(ids, true, ["a receipt"]),
  ...cases(ids, false, ["--expected"]),
  ...cases(runId, true, ["--expected with its turn"]),
  ...cases(threadId, false, ["--expected with its turn"]),
]);
