import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-03-02T12:00:00+00:00";
const ref = "github.com/o/r#12";
const rung = "claude:claude-opus-5-5@high";
const identity = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/o/r" },
};
const assets = `version: 1
preferences:
  pay_per_use: never
providers:
  - id: claude
    models: [claude-opus-5-5]
`;

type Fields = Record<string, unknown>;

const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  run_id: "sel-1",
  role: "reviewer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
  provisional: false,
  ref_identity: identity,
  ...over,
});

const stale = { ts: "2026-03-01T11:00:00+00:00" };
const lines = (...rows: Fields[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");

function tree(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => !name.split("/").includes(".git"))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const isFile = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
      return [name, isFile ? readFileSync(path, "latin1") : "/"];
    });
}

function makeSandbox(
  homeFiles: Record<string, string>,
  workFiles: Record<string, string> = {},
  options: { git?: boolean | undefined; remote?: string | undefined } = {},
) {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-early-defers-"));
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  for (const [name, text] of Object.entries({ "assets.yaml": assets, ...homeFiles })) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  for (const [name, text] of Object.entries(workFiles)) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), text);
  }
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  };
  if (options.git === true) {
    assert.equal(spawnSync("git", ["init", "-q", work], { env }).status, 0);
    if (options.remote !== undefined) {
      assert.equal(
        spawnSync("git", ["-C", work, "remote", "add", "origin", options.remote], { env }).status,
        0,
      );
    }
    writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
  }
  const runPy = (args: string[]) =>
    spawnSync("python3", [orch, "dispatch-check", ...args], {
      cwd: work,
      encoding: "utf8",
      input: "",
      timeout: 60_000,
      env,
    });
  return { base, home, work, env, runPy };
}

type EarlyCase = {
  name: string;
  args: string[];
  reason: string;
  home: Record<string, string>;
  work?: Record<string, string>;
  git?: boolean;
  remote?: string;
};

const earlyDefers: EarlyCase[] = [
  {
    name: "non-ASCII ref reads past prepareReceiptInput to a split ledger",
    args: ["--ref", "r\u00e9f", "--selection", "sel-1", "--now", NOW],
    reason: "unsupported ledger layout",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
  },
  {
    name: "non-ASCII selection defers before reading a split ledger",
    args: ["--ref", "x", "--selection", "s\u00e9l", "--now", NOW],
    reason: "non-ASCII run ID",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
  },
  {
    name: "date-only --now reads past prepareReceiptInput to Skill-version policy",
    args: ["--ref", "x", "--selection", "sel-1", "--now", "2026-03-02"],
    reason: "repository policy needs Python",
    home: {
      "assets.yaml": "harnesses:\n  t3: {}\n",
      "plans/p.md": "## Current state\n<!-- orch:paused {] -->\n",
      "ledger.jsonl": "",
      "ledger.jsonl.order": "",
    },
    work: { "AGENTS.md": "## Orchestration\n\n- Skill-version: 999.0.0\n" },
  },
  {
    name: "malformed --now defers before reading policy, assets, plans, or ledger",
    args: ["--ref", "x", "--selection", "sel-1", "--now", "2026-03-02T99:00:00Z"],
    reason: "timestamp form",
    home: {
      "assets.yaml": "harnesses:\n  t3: {}\n",
      "plans/p.md": "## Current state\n<!-- orch:paused {] -->\n",
      "ledger.jsonl": "",
      "ledger.jsonl.order": "",
    },
    work: { "AGENTS.md": "## Orchestration\n\n- Skill-version: 999.0.0\n" },
  },
  {
    name: "lexical parent --ledger reads past prepareReceiptInput to Skill-version policy",
    args: ["--ref", "x", "--selection", "sel-1", "--ledger", "a/../l.jsonl", "--now", NOW],
    reason: "repository policy needs Python",
    home: {
      "assets.yaml": "harnesses:\n  t3: {}\n",
      "plans/p.md": "## Current state\n<!-- orch:paused {] -->\n",
    },
    work: { "AGENTS.md": "## Orchestration\n\n- Skill-version: 999.0.0\n" },
  },
  {
    name: "trailing-slash --ledger path defers before reading policy, assets, plans, or ledger",
    args: ["--ref", "x", "--selection", "sel-1", "--ledger", "l.jsonl/", "--now", NOW],
    reason: "path form",
    home: {
      "assets.yaml": "harnesses:\n  t3: {}\n",
      "plans/p.md": "## Current state\n<!-- orch:paused {] -->\n",
    },
    work: { "AGENTS.md": "## Orchestration\n\n- Skill-version: 999.0.0\n" },
  },
  {
    name: "orchestrator receipt defers on a path-shaped ref",
    args: ["--ref", "#5/bad", "--selection", "sel-1", "--now", NOW],
    reason: "ref spelling needs Python",
    home: {
      "ledger.jsonl": lines(
        receipt({
          role: "orchestrator",
          exact_shorthand: true,
          ref: "#5",
          ref_identity: undefined,
          complexity: null,
          risk: null,
          rubric: null,
        }),
      ),
    },
    git: true,
  },
  {
    name: "receipt ref mismatch defers before subjectOf reads git or ledger",
    args: [
      "--ref",
      "github.com/o/r#13",
      "--selection",
      "sel-1",
      "--now",
      NOW,
      "--worker-run",
      "run-1",
      "--provider",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--service-tier",
      "default",
    ],
    reason: "the receipt names another ref",
    home: { "ledger.jsonl": lines(receipt()) },
    git: true,
    remote: "https://github.com/o/other.git",
  },
  {
    name: "accepted receipt with --observed defers without writing",
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--observed", "missing.json"],
    reason: "observed or resumed",
    home: { "ledger.jsonl": lines(receipt()) },
    git: true,
    remote: "https://github.com/o/r.git",
  },
  {
    name: "invalid --worker-run defers before subjectOf reads git or ledger",
    args: [
      "--ref",
      ref,
      "--selection",
      "sel-1",
      "--now",
      NOW,
      "--worker-run",
      "bad id",
      "--provider",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--service-tier",
      "default",
    ],
    reason: "worker run",
    home: { "ledger.jsonl": lines(receipt()) },
    git: true,
    remote: "https://github.com/o/other.git",
  },
  {
    name: "--observed file defers before reading a split ledger",
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--observed", "seen.json"],
    reason: "observed or resumed",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
  },
  {
    name: "invalid --observed JSON defers before reading a split ledger",
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--observed", "seen.json"],
    reason: "observed settings need Python: invalid json",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
    work: { "seen.json": "{" },
  },
  {
    name: "mixed --observed and settings flags defer before reading a split ledger",
    args: ["--ref", ref, "--selection", "sel-1", "--observed", "seen.json", "--model", "model"],
    reason: "observed settings need Python: exclusive flags",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
  },
  {
    name: "a split ledger defers before resolving a different observed turn",
    args: [
      "--ref",
      ref,
      "--selection",
      "sel-1",
      "--observed",
      "seen.json",
      "--worker-run",
      "other",
    ],
    reason: "unsupported ledger layout",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
    work: {
      "seen.json": JSON.stringify({
        run: "actual",
        provider: "claude",
        model: "claude-opus-5-5",
        effort: "high",
      }),
    },
  },
  ...[
    { name: "tilde", path: "~/seen.json", reason: "observed or resumed" },
    { name: "NUL", path: "seen\0.json", reason: "observed value" },
    { name: "oversized", path: "large.json", reason: "observed or resumed" },
    { name: "unreadable", path: "missing.json", reason: "observed or resumed" },
  ].map(({ name, path, reason }) => ({
    name: `resumed observation ${name} defers safely`,
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--observed", path, "--resumed"],
    reason,
    home: { "ledger.jsonl": lines(receipt()) },
    work: { "large.json": " ".repeat(256 * 1024 + 1) },
  })),
  {
    name: "--resumed defers on a split ledger",
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--resumed"],
    reason: "unsupported ledger layout",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
  },
  {
    name: "non-ASCII --model defers before reading a split ledger",
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--model", "m\u00e9"],
    reason: "observed value",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
  },
  {
    name: "non-default --service-tier defers before reading a split ledger",
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--service-tier", "fast"],
    reason: "a service tier other than default",
    home: { "ledger.jsonl": "", "ledger.jsonl.order": "" },
  },
  {
    name: "review.repo_transfers defers before reading a split ledger",
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW],
    reason: "repository transfers",
    home: {
      "assets.yaml": assets.replace("never", "never\n  review:\n    repo_transfers: 5"),
      "ledger.jsonl": "",
      "ledger.jsonl.order": "",
    },
  },
  {
    name: "dispatch.verify off defers before reading a split ledger",
    args: ["--ref", ref, "--selection", "sel-1", "--now", NOW],
    reason: "dispatch verification is not check",
    home: {
      "assets.yaml": assets.replace("never", "never\n  dispatch:\n    verify: off"),
      "ledger.jsonl": "",
      "ledger.jsonl.order": "",
    },
  },
  {
    name: "stale receipt with --observed and --resumed defers before reading ledger",
    args: [
      "--ref",
      ref,
      "--selection",
      "sel-1",
      "--now",
      NOW,
      "--observed",
      "missing.json",
      "--resumed",
    ],
    reason: "observed or resumed",
    home: { "ledger.jsonl": lines(receipt(stale)) },
  },
  {
    name: "exact_shorthand mismatch with --observed defers before reading ledger or git",
    args: ["--ref", "#6", "--selection", "sel-1", "--now", NOW, "--observed", "missing.json"],
    reason: "observed or resumed",
    home: {
      "ledger.jsonl": lines(
        receipt({ exact_shorthand: true, ref: "#5", role: "implementer", ref_identity: undefined }),
      ),
    },
    git: true,
    remote: "https://github.com/o/r.git",
  },
];

for (const spec of earlyDefers) {
  await test(`early defer: ${spec.name}`, () => {
    const box = makeSandbox(spec.home, spec.work, { git: spec.git, remote: spec.remote });
    try {
      const before = [tree(box.home), tree(box.work)];
      const actual = runDispatchCheck(spec.args, {
        cwd: box.work,
        assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: box.work,
        env: box.env,
      });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.equal(actual.reason, spec.reason);
      assert.deepEqual([tree(box.home), tree(box.work)], before);
      // A NUL cannot be passed in an OS process argument.
      if (!spec.args.some((arg) => arg.includes("\0"))) box.runPy(spec.args);
    } finally {
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

type HandledCase = {
  name: string;
  args: string[];
  home: Record<string, string>;
  git?: boolean;
  remote?: string;
};

const preservedRefusals: HandledCase[] = [
  {
    name: "blank ref with non-ASCII selection still refuses as Python does",
    args: ["--ref", " ", "--selection", "s\u00e9l", "--now", NOW],
    home: { "ledger.jsonl": lines(receipt(stale)) },
  },
];

for (const spec of preservedRefusals) {
  await test(`preserved refusal: ${spec.name}`, () => {
    const box = makeSandbox(spec.home, {}, { git: spec.git, remote: spec.remote });
    try {
      const before = [tree(box.home), tree(box.work)];
      const actual = runDispatchCheck(spec.args, {
        cwd: box.work,
        assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: box.work,
        env: box.env,
      });
      assert.deepEqual([tree(box.home), tree(box.work)], before);
      const expected = box.runPy(spec.args);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
    } finally {
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}
