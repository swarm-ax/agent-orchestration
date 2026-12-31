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
      name: "explicit assets in cap command",
      args: [...item, "--assets", "config/assets.yaml"],
      assets: null,
      files: { "config/ledger.jsonl": rounds },
      env: { AO_LEDGER_CACHE: "0" },
      python: "--assets config/assets.yaml",
    },
    {
      name: "63-character local item",
      args: item.map((x) => (x === "seed" ? "x".repeat(63) : x)),
      assets: null,
      python: "dispatch",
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
      name: "orchestrator history requires identity admission",
      args: [...orch, "--complexity", "standard", "--risk", "low"],
      home: { "ledger.jsonl": rounds },
      env: { AO_LEDGER_CACHE: "0" },
      assets: null,
      python: "ignored",
    },
    ...["5", "#5", "pr-5", "PR #5", "owner/repo#5", "https://github.com/owner/repo/pull/5"].map(
      (ref) => ({
        name: "orchestrator identity with " + ref,
        args: orch.map((x) => (x === "seed" ? "PR-5" : x)),
        assets: null,
        home: { "ledger.jsonl": rounds.replaceAll("seed", ref) },
        env: { AO_LEDGER_CACHE: "0" },
        python: "action:",
      }),
    ),
    {
      name: "64-character local item",
      args: item.map((x) => (x === "seed" ? "x".repeat(64) : x)),
      assets: null,
      home: { "ledger.jsonl": rounds.replaceAll("seed", "x".repeat(64)) },
      env: { AO_LEDGER_CACHE: "0" },
      python: "review-round --cap",
    },
    {
      name: "rotated cache without active ledger",
      args: item,
      assets: null,
      home: { "ledger.jsonl.archive-0000000000000001": "" },
      reason: "selection cache update",
    },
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
