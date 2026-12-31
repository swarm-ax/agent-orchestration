// Query routes: an implicit plan implementer, a local item on defaults, and the
// orchestrator ladder (including phase and surface). They never lock or write.
// Custom paths, sidecars, ambiguous plans and pending gates defer before effects.
import { compare, plain } from "./select-sandbox.process.test.ts";

const offers = ["--available", "codex:gpt-6-2-sol", "--ref", "seed"];
const item = [...offers, "--complexity", "standard", "--risk", "low"];
const plan = [...item, "--plan", "garden"];
const orch = [...offers, "--role", "orchestrator", "--coordination", "1"];
const garden =
  "## Current state\n\n| ID | Item | State | Needs owner |\n| --- | --- | --- | --- |\n| seed | Seed | pending | no |\n";
const home = { "plans/garden.md": garden };
const rounds = Array.from(
  { length: 3 },
  (_, n) =>
    JSON.stringify({
      event: "review-round",
      repo: "work",
      ref: "seed",
      run_id: "turn-" + n,
      result: "findings",
    }) + "\n",
).join("");
await compare(
  [
    {
      name: "implicit plan implementer",
      args: plan,
      assets: plain,
      home,
      git: true,
      python: "dispatch",
    },
    { name: "local item without assets", args: item, assets: null, python: "dispatch" },
    {
      name: "worker cap without assets",
      args: item,
      assets: null,
      home: { "ledger.jsonl": rounds },
      env: { AO_LEDGER_CACHE: "0" },
      python: "review-round --cap",
    },
    {
      name: "orchestrator surface",
      args: [...orch, "--surface-rule", "phases"],
      assets: null,
      python: "surface: conversation",
    },
    {
      name: "orchestrator ignores worker cap",
      args: [...orch, "--complexity", "standard", "--risk", "low"],
      home: { "ledger.jsonl": rounds },
      env: { AO_LEDGER_CACHE: "0" },
      assets: null,
      python: "ignored",
    },
    {
      name: "phased orchestrator",
      args: [...orch, "--phase", "supervise", "--current", "codex:gpt-6-2-sol@high"],
      assets: plain,
      git: true,
      python: "phase effort",
    },
  ],
  [
    {
      name: "empty active ledger still populates the cache",
      args: item,
      assets: null,
      home: { "ledger.jsonl": "" },
      reason: "selection cache update",
    },
    {
      name: "cache update remains deferred",
      args: item,
      assets: null,
      home: { "ledger.jsonl": rounds },
    },
    {
      name: "implicit plan with dispatch history",
      args: plan,
      assets: plain,
      home: { ...home, "plans/garden.md.dispatch.json": "{}" },
    },
    {
      name: "implicit plan with a second ready item",
      args: plan,
      assets: plain,
      home: { "plans/garden.md": garden + "| next | More | pending | no |\n" },
    },
    {
      name: "query with a gate",
      args: orch,
      assets: plain,
      home: { "ledger.jsonl.gates.json": "{}" },
    },
    {
      name: "default local catalog is a directory",
      args: item,
      assets: null,
      home: { "catalog.local.yaml/entry": "data" },
    },
    {
      name: "plan is a directory",
      args: plan,
      assets: plain,
      home: { "plans/garden.md/entry": "data" },
    },
    { name: "custom catalog", args: [...orch, "--catalog", "custom"], assets: null },
    { name: "custom plans", args: [...plan, "--plans-dir", "custom"], assets: plain, home },
  ],
);
