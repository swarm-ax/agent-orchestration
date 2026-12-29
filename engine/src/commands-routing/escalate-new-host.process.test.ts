// `escalate` on a host without an assets file, or without the folder its ledger goes in.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  ledgerRow,
  replace,
  runCases,
  type Case,
  type Edit,
} from "./escalate-harness.process.test.ts";
import { loadSelectHost } from "./select-host.ts";
import { selectJournal } from "./select-journal.ts";
import { guarded, handled } from "./types.ts";

const all =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };
const without =
  (...names: string[]): Edit =>
  (config) => {
    for (const name of names) rmSync(join(config, name), { recursive: true, force: true });
  };
const noAssets = without("assets.yaml");
const history = ["", ".receipts", ".gates.json", ".archive-0000000000000001"].map(
  (suffix) => `ledger.jsonl${suffix}`,
);
const state = [...history, "plans"];
const spent = (ts = "2026-12-01T10:14:00+00:00"): Edit =>
  ledgerRow({
    event: "escalate",
    role: "implementer",
    from: "codex:gpt-6-2-sol@low",
    to: "codex:gpt-6-2-sol@medium",
    cause: "rework",
    ts,
  });
const cooling = ledgerRow({
  event: "capacity",
  provider: "codex",
  model: "gpt-6-2-sol",
  step: 0,
  until: "2099-01-01T00:00:00+00:00",
});
const orchestrator = {
  "--role": "orchestrator",
  "--coordination": "1",
  "--complexity": null,
  "--risk": null,
};
const next = "escalation 1 of 2";
const work = (config: string, name: string): string => join(config, "../../../orchard", name);

const localModel = `models:
  - id: zed-1
    name: Zed
    family: zed
    context_window: 100000
    cost: normal
    rating: rated
    scores: {low: 40, medium: 52, high: 54}
    confidence: high
    source: x
    notes: x
`;

const defaults: Case[] = [
  { name: "no assets file", edit: noAssets, says: next },
  { name: "no assets file, orchestrator", edit: noAssets, flags: orchestrator, says: next },
  {
    name: "no assets file reads the spent escalations",
    edit: all(spent(), spent("2026-12-02T10:14:00+00:00"), noAssets),
    code: 3,
    says: "escalation cap reached (2 of 2)",
  },
  {
    name: "no assets file reads a cooldown",
    edit: all(cooling, noAssets),
    says: "-> claude/claude-opus-5-5 @ xhigh",
  },
  {
    name: "no assets file grants no emergency effort",
    edit: noAssets,
    append: ["--approved", "--to", "codex:gpt-6-2-sol@max"],
    code: 3,
    quiet: true,
    says: "approved_emergency",
  },
  {
    name: "no assets file beside a local catalog",
    edit: all(noAssets, (config) => {
      writeFileSync(join(config, "catalog.local.yaml"), "models: []\n");
    }),
    says: next,
  },
  {
    name: "no assets file reads a model only the local catalog names",
    edit: all(noAssets, (config) => {
      writeFileSync(join(config, "catalog.local.yaml"), localModel);
    }),
    flags: { "--current": "codex:zed-1@low", "--available": "codex:zed-1" },
    says: "codex/zed-1 @ low -> codex/zed-1 @ medium",
  },
  {
    name: "only plans",
    edit: without("assets.yaml", "catalog.local.yaml", ...history),
    says: next,
  },
  {
    name: "only a local catalog",
    edit: all(without("assets.yaml", ...state), (config) => {
      writeFileSync(join(config, "catalog.local.yaml"), "models: []\n");
    }),
    says: next,
  },
  {
    name: "only a ledger",
    edit: all(spent(), without("assets.yaml", "catalog.local.yaml", ...state.slice(1))),
    says: "2 of 2",
  },
  {
    name: "an empty folder",
    edit: without("assets.yaml", "assets-scan.yaml", "catalog.local.yaml", ...state),
    says: next,
  },
  {
    name: "another assets path that names no file",
    append: ["--assets", "none.yaml"],
    says: "--assets none.yaml",
  },
  {
    name: "a dangling assets link needs Python",
    edit: all(noAssets, (config) => {
      symlinkSync("gone", join(config, "assets.yaml"));
    }),
    reason: "dangling input",
  },
];

const nested = { "--ledger": "new/deep/ledger.jsonl" };
const folders: Case[] = [
  { name: "no state folder", edit: without("."), says: next },
  { name: "no configuration folder", edit: without(".."), says: next },
  { name: "no state folder, dry", edit: without("."), append: ["--dry-run"], says: next },
  {
    name: "no state folder and no offer",
    edit: without("."),
    flags: { "--available": "" },
    code: 2,
    quiet: true,
  },
  { name: "a ledger in new folders", flags: nested, says: next },
  { name: "a dry run makes no folder", flags: nested, append: ["--dry-run"], says: next },
  {
    name: "a friction signal in new folders",
    edit: replace("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
    flags: nested,
    code: 3,
    says: "escalation cap reached (0 of 0)",
  },
  {
    name: "a ledger below a file needs Python",
    edit: (config) => {
      writeFileSync(work(config, "plain"), "x");
    },
    flags: { "--ledger": "plain/ledger.jsonl" },
    reason: "ledger parent is not a directory",
  },
  {
    name: "a ledger below a closed folder needs Python",
    edit: (config) => {
      mkdirSync(work(config, "closed"), { mode: 0o555 });
    },
    flags: { "--ledger": "closed/new/ledger.jsonl" },
    reason: "the store defers the review row",
  },
];

const refused: Case[] = [
  [
    "another repository's URL",
    "https://github.com/acme/meadow/pull/41",
    "no remote proves the ref",
  ],
  ["a ref past 64 characters", `fix/x${"-".repeat(60)}`, "escalation ref or checkout"],
].flatMap(([name = "", ref = "", reason = ""]) =>
  [noAssets, without(".")].map((edit, index) => ({
    name: `${name} needs Python without ${index === 0 ? "assets" : "a state folder"}`,
    edit,
    flags: { "--ref": ref },
    reason,
  })),
);

runCases([...defaults, ...folders, ...refused]);

/** Loads an empty host the way `escalate` does. */
function bare(t: TestContext, options: Parameters<typeof loadSelectHost>[3] = {}) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "escalate-bare-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const assets = join(home, "assets.yaml");
  const env = { cwd: home, assetsPath: assets, repoRoot: home, env: { HOME: home } };
  const load = () =>
    loadSelectHost(env, "", undefined, { bare: true, project: (map) => map, ...options });
  return { assets, load };
}

void test("a host without assets notices a file made after it was read", (t) => {
  const { assets, load } = bare(t);
  const { journal } = load();
  assert.equal(journal.verify(), true);
  writeFileSync(assets, "version: 1\n");
  assert.equal(journal.verify(), false);
});

void test("assets that appear, still empty, right before they are read need Python", (t) => {
  const inputs = selectJournal();
  const read = (file: string, max: number) => {
    if (file.endsWith("assets.yaml")) writeFileSync(file, "");
    return inputs.read(file, max);
  };
  const { load } = bare(t, { inputs: { ...inputs, read } });
  const result = guarded(() => {
    load();
    return handled(0, []);
  });
  assert.deepEqual(result, { kind: "defer", reason: "assets changed" });
});
