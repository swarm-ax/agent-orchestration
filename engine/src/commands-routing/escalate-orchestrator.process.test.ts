import { ledgerRow, pref, replace, runCases, type Case } from "./escalate-harness.process.test.ts";

const sol = "codex:gpt-6-2-sol";
const astra = "codex:gpt-6-3-astra";
const argon = "antigravity:gemini-4-argon";
const opus = "claude:claude-opus-5-5";

function singleOwner(config: string): void {
  for (const name of ["compost", "irrigation", "pruning"])
    replace(`plans/${name}.md`, "- Owner thread: t-1", "- Owner thread: t-2")(config);
}

const cases: Case[] = [
  {
    name: "an explicit same-provider rung wins over an earlier cross-provider rung",
    edit: pref(`orchestrator: {ladder: ["${opus}@high", "${sol}@high"]}`),
    says: "codex/gpt-6-2-sol @ high",
  },
  {
    name: "an explicit ladder without surviving entries falls back to automatic",
    edit: pref(`orchestrator: {ladder: [missing, "${sol}@max"]}`),
    says: "codex/gpt-6-2-sol @ high",
  },
  {
    name: "a surviving same-provider rung that cannot improve prints the configured notes",
    edit: pref(
      `orchestrator: {ladder: ["${sol}@medium", "${sol}@low", "${sol}@max", "${sol}@none", "missing:model@high"]}`,
    ),
    code: 2,
    quiet: true,
    says: "below T3 floor",
    flags: { "--coordination": "2" },
  },
  {
    name: "an unrated effort can step to a rated effort on the same model",
    flags: { "--current": `${argon}@medium`, "--available": `${argon},${opus}` },
    says: "gemini-4-argon @ high",
  },
  {
    name: "an explicit cross-provider rung asks the coordinator",
    edit: (config) => {
      singleOwner(config);
      pref(`orchestrator: {ladder: ["${opus}@high"]}`)(config);
    },
    flags: { "--current": `${sol}@low` },
    says: "ask coordinator t-coordinator: approve provider switch",
    code: 3,
    quiet: true,
  },
  ...["\u00a0", "\u3000", "\u2003", "\u0085"].map((space): Case => ({
    name: `a fence closed before U+${space.charCodeAt(0).toString(16)} still asks the coordinator`,
    edit: (config) => {
      singleOwner(config);
      const example = "```\nexample\n```" + space + "\n\n";
      replace("plans/harvest.md", "orch:paused", "orch:noted")(config);
      replace("plans/harvest.md", "## Current state", example + "## Current state")(config);
    },
    flags: { "--current": `${argon}@high`, "--available": `${argon},${opus}` },
    says: "ask coordinator t-coordinator: approve provider switch",
    code: 3,
    quiet: true,
  })),
  {
    name: "a cross-provider rung asks the user if the plan has no coordinator",
    edit: replace("plans/harvest.md", "- Reports to: t-coordinator", "- Reports to: <none>"),
    flags: { "--current": `${argon}@high`, "--available": `${argon},${opus}` },
    says: "ask the user once before switching",
    code: 3,
    quiet: true,
  },
  {
    name: "a provider-switch ask displays the offered alias and reruns with the catalog ID",
    edit: pref(`orchestrator: {ladder: ["${sol}@high"]}`),
    flags: { "--current": `${argon}@high`, "--available": `${argon},codex:gpt-6.2-sol` },
    says: "once approved, rerun this escalate with --approved --to codex:gpt-6-2-sol@high",
    code: 3,
    quiet: true,
  },
  {
    name: "findings do not propose a stronger rung from another provider",
    flags: {
      "--cause": "findings",
      "--findings": "3",
      "--current": `${argon}@high`,
      "--available": `${argon},${opus}`,
    },
    says: "no same-provider rung above",
    quiet: true,
  },
  {
    name: "findings can ask for a same-provider emergency model",
    flags: {
      "--cause": "findings",
      "--findings": "3",
      "--current": `${sol}@high`,
      "--available": `${sol},${astra}`,
    },
    says: "only emergency models or efforts are higher: codex:gpt-6-3-astra@medium",
    code: 3,
    quiet: true,
  },
  {
    name: "an explicitly configured emergency rung is offered at its configured effort",
    edit: pref(`orchestrator: {ladder: ["${sol}@high", "${astra}@high"]}`),
    flags: { "--current": `${sol}@high`, "--available": `${sol},${astra}` },
    says: "only emergency models or efforts are higher: codex:gpt-6-3-astra@high",
    code: 3,
    quiet: true,
  },
  {
    name: "a cooling route is retried before asking about a higher emergency rung",
    edit: ledgerRow({
      event: "capacity",
      provider: "codex",
      model: "gpt-6-2-sol",
      step: 0,
      until: "2099-01-01T00:00:00+00:00",
    }),
    flags: { "--current": `${sol}@high`, "--available": `${sol},${astra}` },
    says: "wait for capacity backoff",
    code: 3,
    quiet: true,
  },
];

runCases(
  cases.map((spec) => ({
    ...spec,
    flags: {
      "--role": "orchestrator",
      "--coordination": "1",
      "--complexity": null,
      "--risk": null,
      ...spec.flags,
    },
  })),
);
