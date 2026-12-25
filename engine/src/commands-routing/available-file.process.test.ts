// Differential parity of `--available @file` in select, defer, and escalate against orch.py.
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";

const capsJson = JSON.stringify({
  providers: [
    {
      providerInstanceId: "claude",
      canRunChildTask: true,
      models: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }],
    },
    {
      providerInstanceId: "codex",
      canRunChildTask: true,
      models: [{ id: "gpt-6-2-sol" }],
    },
    {
      providerInstanceId: "disabled_pool",
      canRunChildTask: false,
      models: [{ id: "gpt-6-2-sol" }],
    },
  ],
});

const emptyCapsJson = JSON.stringify({
  providers: [{ providerInstanceId: "claude", canRunChildTask: false, models: [{ id: "m" }] }],
});

const pairsText = [
  "# discovered pairs",
  "claude:claude-opus-5-5, claude:claude-sonnet-5-5 # active",
  "codex:gpt-6-2-sol",
  "",
].join("\n");

const ranked: Case[] = [
  {
    name: "select @caps.json capabilities discovery",
    args: ["--available", "@caps.json", "--complexity", "standard", "--risk", "low"],
    assets: plain,
    files: { "caps.json": capsJson },
  },
  {
    name: "select @pairs.txt plain pairs with comments",
    args: ["--available", "@pairs.txt", "--complexity", "standard", "--risk", "low"],
    assets: plain,
    files: { "pairs.txt": pairsText },
  },
  {
    name: "select @missing.json unreadable file",
    args: ["--available", "@missing.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
  },
  {
    name: "select bare @ path",
    args: ["--available", "@", "--complexity", "standard", "--risk", "low"],
    assets: null,
  },
  {
    name: "select @broken.json invalid JSON",
    args: ["--available", "@broken.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "broken.json": "{invalid" },
  },
  {
    name: "select @empty-caps.json no child-capable provider",
    args: ["--available", "@empty-caps.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "empty-caps.json": emptyCapsJson },
  },
  {
    name: "defer @pairs.txt missing tier refusal",
    command: "defer",
    args: ["--ref", "X", "--available", "@pairs.txt"],
    assets: null,
    files: { "pairs.txt": pairsText },
  },
  {
    name: "escalate @caps.json bad current refusal",
    command: "escalate",
    args: [
      "--role",
      "implementer",
      "--ref",
      "X",
      "--current",
      "not-a-rung",
      "--cause",
      "rework",
      "--available",
      "@caps.json",
    ],
    assets: null,
    files: { "caps.json": capsJson },
  },
  {
    name: "select @caps.json with two same-family pools",
    args: ["--available", "@caps.json", "--complexity", "hard", "--risk", "low"],
    assets: assets(pool("claude"), pool("codex")),
    files: { "caps.json": capsJson },
  },
];

const deferred: Case[] = [
  {
    name: "select @file with non-ASCII content defers",
    args: ["--available", "@nonascii.txt", "--complexity", "standard", "--risk", "low"],
    assets: null,
    files: { "nonascii.txt": "claude:mod\u00e9l\n" },
    reason: "discovery file holds non-ASCII text",
  },
  {
    name: "select unreadable @file beside plans dir defers",
    args: ["--available", "@missing.json", "--complexity", "standard", "--risk", "low"],
    assets: null,
    home: { "plans/x.md": "# x\n" },
    reason: "pause state may precede --available @file error",
  },
];

await compare(ranked, deferred);
