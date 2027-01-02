import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { comparable } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { runPlansItem, type PlansEnv } from "./entry.ts";
import { NOW, plan, row } from "./item-harness.process.test.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const python = dirname(execFileSync("which", ["python3"], { encoding: "utf8" }).trim());
const PATH = `${python}:/bin`;

type RepoSetup = {
  /** Directory name under `work` (default: created only when `repo` is provided). */
  path: string;
  git?: string;
  files?: Record<string, string>;
};

type RepoCase = {
  name: string;
  args: (box: Box) => string[];
  files?: Record<string, string>;
  home?: Record<string, string>;
  repos?: RepoSetup[];
  links?: [string, string][];
  defers?: boolean;
  reason?: string;
  env?: Record<string, string>;
};

type Box = { dir: string; home: string; work: string };

function build(c: RepoCase): Box {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "item-repo-")));
  const [home, work] = [join(dir, "home"), join(dir, "work")];
  mkdirSync(home);
  mkdirSync(work);
  for (const [name, body] of Object.entries(c.home ?? {})) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), body);
  }
  for (const [name, body] of Object.entries(c.files ?? {})) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), body);
  }
  for (const repo of c.repos ?? []) {
    const repoDir = join(work, repo.path);
    mkdirSync(repoDir, { recursive: true });
    if (repo.git !== undefined) {
      execFileSync("git", ["init", "-q", repoDir]);
      if (repo.git !== "")
        execFileSync("git", ["-C", repoDir, "remote", "add", "origin", repo.git]);
    }
    for (const [name, body] of Object.entries(repo.files ?? {})) {
      mkdirSync(dirname(join(repoDir, name)), { recursive: true });
      writeFileSync(join(repoDir, name), body);
    }
  }
  for (const [name, target] of c.links ?? []) {
    symlinkSync(join(work, target), join(work, name));
  }
  return { dir, home, work };
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const info = lstatSync(join(dir, name));
    if (info.isFile())
      out[name] =
        `${(info.mode & 0o7777).toString(8)} ${comparable(name, readFileSync(join(dir, name)).toString("latin1"))}`;
  }
  return out;
}

const envOf = (box: Box, c: RepoCase): PlansEnv => ({
  cwd: box.work,
  assetsPath: join(box.home, "assets.yaml"),
  home: box.home,
  repoRoot: box.work,
  env: { PATH, HOME: box.home, ...c.env },
});

const oracleRun = (
  args: readonly string[],
  c: RepoCase,
  refBox: Box,
): import("node:child_process").SpawnSyncReturns<string> =>
  spawnSync(orch.file, [...orch.lead, "item", ...args], {
    cwd: refBox.work,
    encoding: "utf8",
    env: {
      HOME: refBox.home,
      XDG_CONFIG_HOME: join(refBox.home, ".config"),
      XDG_STATE_HOME: join(refBox.home, ".local/state"),
      XDG_CACHE_HOME: join(refBox.home, ".cache"),
      PATH,
      ...c.env,
      AGENT_ORCHESTRATION_ASSETS: join(refBox.home, "assets.yaml"),
      _AO_HANDED_OFF: "1",
    },
  });

const BASE = plan([row("a", "First"), row("b", "Second")]);
const ASSETS = "providers: []\n";
const RETRO_ASSETS =
  "providers: []\npreferences:\n  retro:\n    advise_on_item_done: true\n    every_n_done: 1\n";

const cases: RepoCase[] = [
  // --- real flag shapes with --repo ---
  {
    name: "--state --repo with origin checkout (blocked advisory uses target repo)",
    args: () => ["p.md", "a", "--state", "blocked", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [{ path: "target", git: "https://github.com/acme/widget.git" }],
  },
  {
    name: "--state --repo with in progress prints --repo relpath in action",
    args: () => ["p.md", "a", "--state", "in progress", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  {
    name: "--state --repo with absolute path prints --repo relpath in action",
    args: (box) => [
      "p.md",
      "a",
      "--state",
      "in progress",
      "--repo",
      join(box.work, "target"),
      ...NOW,
    ],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  {
    name: "--ref --repo",
    args: () => ["p.md", "a", "--ref", "#42", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    repos: [{ path: "target", git: "https://github.com/acme/widget.git" }],
  },
  {
    name: "--thread --repo",
    args: () => ["p.md", "a", "--thread", "t-2", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  {
    name: "--new --state --repo",
    args: () => ["p.md", "NewItem", "--new", "--state", "in progress", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  {
    name: "--ref --state --repo",
    args: () => ["p.md", "a", "--ref", "#99", "--state", "blocked", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [{ path: "target", git: "https://github.com/acme/widget.git" }],
  },
  {
    name: "--thread --thread-harness --state --repo",
    args: () => [
      "p.md",
      "a",
      "--thread",
      "t-2",
      "--thread-harness",
      "t3",
      "--state",
      "in progress",
      "--repo",
      "target",
      ...NOW,
    ],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  {
    name: "--thread --ref --state --repo",
    args: () => [
      "p.md",
      "a",
      "--thread",
      "t-2",
      "--ref",
      "#7",
      "--state",
      "in progress",
      "--repo",
      "target",
      ...NOW,
    ],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  {
    name: "--state --repo with AGENTS.md Repo-name overrides folder name",
    args: () => ["p.md", "a", "--state", "blocked", "--repo", "wt-1234", ...NOW],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [
      {
        path: "wt-1234",
        files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: custom-app\n" },
      },
    ],
  },
  {
    name: "--state done --repo uses target repo for retro advisory",
    args: () => ["p.md", "a", "--state", "done", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    home: {
      "assets.yaml": RETRO_ASSETS,
      "ledger.jsonl": `${JSON.stringify({ ts: "2026-02-01T00:00:00+00:00", event: "complete", repo: "widget", ref: "x", role: "implementer", outcome: "done" })}\n`,
    },
    repos: [{ path: "target", git: "https://github.com/acme/widget.git" }],
  },
  {
    name: "--repo= equals form",
    args: () => ["p.md", "a", "--state", "in progress", "--repo=target", ...NOW],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  // --- real flag shapes with --repo-dir ---
  {
    name: "--state --ref --thread --thread-harness --repo-dir",
    args: () => [
      "p.md",
      "a",
      "--state",
      "in progress",
      "--ref",
      "#12",
      "--thread",
      "t-9",
      "--thread-harness",
      "t3",
      "--repo-dir",
      "target",
      ...NOW,
    ],
    files: { "p.md": BASE },
    repos: [{ path: "target", git: "https://github.com/acme/widget.git" }],
  },
  {
    name: "--state --thread --thread-harness --repo-dir",
    args: () => [
      "p.md",
      "a",
      "--state",
      "in progress",
      "--thread",
      "t-9",
      "--thread-harness",
      "t3",
      "--repo-dir",
      "target",
      ...NOW,
    ],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  {
    name: "--state --repo-dir with in progress prints --repo relpath in action",
    args: () => ["p.md", "a", "--state", "in progress", "--repo-dir", "target", ...NOW],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
  },
  {
    name: "--repo-dir= equals form",
    args: () => ["p.md", "a", "--state", "blocked", "--repo-dir=target", ...NOW],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [{ path: "target", git: "https://github.com/acme/widget.git" }],
  },
  // --- precedence when both are given ---
  {
    name: "--repo then --repo-dir: last wins",
    args: () => [
      "p.md",
      "a",
      "--state",
      "blocked",
      "--repo",
      "first",
      "--repo-dir",
      "second",
      ...NOW,
    ],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [
      { path: "first", git: "https://github.com/acme/one.git" },
      { path: "second", git: "https://github.com/acme/two.git" },
    ],
  },
  {
    name: "--repo-dir then --repo: last wins",
    args: () => [
      "p.md",
      "a",
      "--state",
      "blocked",
      "--repo-dir",
      "first",
      "--repo",
      "second",
      ...NOW,
    ],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [
      { path: "first", git: "https://github.com/acme/one.git" },
      { path: "second", git: "https://github.com/acme/two.git" },
    ],
  },
  {
    name: "--note --repo-dir does not confuse --note value with flag",
    args: () => ["p.md", "a", "--note", "--repo-dir", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "flag value needs argparse",
  },
  // --- counterexamples / safe defers (zero bytes written) ---
  {
    name: "missing --repo directory defers without writing",
    args: () => ["p.md", "a", "--state", "done", "--repo", "missing-dir", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "checkout",
  },
  {
    name: "missing --repo-dir directory defers without writing",
    args: () => ["p.md", "a", "--state", "done", "--repo-dir", "missing-dir", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "checkout",
  },
  {
    name: "--repo pointing at a file defers without writing",
    args: () => ["p.md", "a", "--state", "done", "--repo", "not-a-dir", ...NOW],
    files: { "p.md": BASE, "not-a-dir": "hi\n" },
    defers: true,
    reason: "checkout",
  },
  {
    name: "--repo with unported Board policy defers without writing",
    args: () => ["p.md", "a", "--state", "done", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: "target",
        files: {
          "AGENTS.md": "## Orchestration\n\n- Board: state_prefixes={pending:[todo]}\n",
        },
      },
    ],
    defers: true,
    reason: "Board",
  },
  {
    name: "--repo-dir with unported Board policy defers without writing",
    args: () => ["p.md", "a", "--state", "done", "--repo-dir", "target", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: "target",
        files: {
          "AGENTS.md": "## Orchestration\n\n- Board: state_prefixes={pending:[todo]}\n",
        },
      },
    ],
    defers: true,
    reason: "Board",
  },
  {
    name: "--repo with missing value defers",
    args: () => ["p.md", "a", "--state", "done", "--repo"],
    files: { "p.md": BASE },
    defers: true,
    reason: "flag value needs argparse",
  },
  {
    name: "--repo-dir with dash-led value defers",
    args: () => ["p.md", "a", "--state", "done", "--repo-dir", "-x"],
    files: { "p.md": BASE },
    defers: true,
    reason: "flag value needs argparse",
  },
  {
    name: "--repo with ~user defers without writing",
    args: () => ["p.md", "a", "--state", "done", "--repo", "~nobody/repo", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "expanduser",
  },
  {
    name: "--add --state --repo defers (unknown flag)",
    args: () => ["p.md", "a", "--add", "--state", "pending", "--repo", "target", ...NOW],
    files: { "p.md": BASE },
    repos: [{ path: "target" }],
    defers: true,
  },
  // --- R1: empty --repo / --repo-dir occurrences must not be masked or treated as `.` ---
  {
    name: "R1: empty --repo-dir= defers without writing",
    args: () => ["p.md", "a", "--state", "pending", "--repo-dir=", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "empty",
  },
  {
    name: "R1: empty --repo= defers without writing",
    args: () => ["p.md", "a", "--state", "pending", "--repo=", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "empty",
  },
  {
    name: "R1: empty --repo-dir= before valid --repo . defers without writing",
    args: () => ["p.md", "a", "--state", "pending", "--repo-dir=", "--repo", ".", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "empty",
  },
  {
    name: "R1: empty --repo= before valid --repo-dir . defers without writing",
    args: () => ["p.md", "a", "--state", "pending", "--repo=", "--repo-dir", ".", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "empty",
  },
  {
    name: "R1: blank --repo '   ' defers without writing",
    args: () => ["p.md", "a", "--state", "pending", "--repo", "   ", ...NOW],
    files: { "p.md": BASE },
    defers: true,
    reason: "empty",
  },
  {
    name: "R1 counterexample: valid --repo ./sub then --repo . lets last win",
    args: () => ["p.md", "a", "--state", "blocked", "--repo", "./sub", "--repo", ".", ...NOW],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [{ path: "sub", git: "https://github.com/acme/sub.git" }],
  },
  // --- R2: subdirectory policy takes precedence over git root policy ---
  {
    name: "R2: --repo target/sub with Board policy defers for --state pending",
    args: () => ["p.md", "a", "--state", "pending", "--repo", "target/sub", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: {
          "sub/AGENTS.md": '## Orchestration\n\n- Board: {"state_prefixes":{"pending":["todo"]}}\n',
        },
      },
    ],
    defers: true,
    reason: "Board",
  },
  {
    name: "R2: --repo target/sub with Retro.advise_on_item_done false suppresses retro advisory",
    args: () => ["p.md", "a", "--state", "done", "--repo", "target/sub", ...NOW],
    files: { "p.md": BASE },
    home: {
      "assets.yaml": RETRO_ASSETS,
      "ledger.jsonl": `${JSON.stringify({ ts: "2026-02-01T00:00:00+00:00", event: "complete", repo: "widget", ref: "x", role: "implementer", outcome: "done" })}\n`,
    },
    repos: [
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: {
          "sub/AGENTS.md": '## Orchestration\n\n- Retro: {"advise_on_item_done":false}\n',
        },
      },
    ],
  },
  {
    name: "R2 counterexample: --repo target/sub without policy falls back to target/AGENTS.md",
    args: () => ["p.md", "a", "--state", "done", "--repo", "target/sub", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: {
          "AGENTS.md": '## Orchestration\n\n- Board: {"state_prefixes":{"pending":["todo"]}}\n',
          "sub/.keep": "",
        },
      },
    ],
    defers: true,
    reason: "Board",
  },
  // --- R3: symlink followed by `..` resolves lexically like Python ---
  {
    name: "R3: --repo link/.. blocked advisory uses lexical dir (work), not symlink target",
    args: () => ["p.md", "a", "--state", "blocked", "--repo", "link/..", ...NOW],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: { "deep/.keep": "" },
      },
    ],
    links: [["link", "target/deep"]],
  },
  {
    name: "R3: --repo link/.. in-progress action prints lexical --repo .",
    args: () => ["p.md", "a", "--state", "in progress", "--repo", "link/..", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: { "deep/.keep": "" },
      },
    ],
    links: [["link", "target/deep"]],
  },
  {
    name: "R3: --repo link/.. done retro advisory uses lexical dir (work), not symlink target",
    args: () => ["p.md", "a", "--state", "done", "--repo", "link/..", ...NOW],
    files: { "p.md": BASE },
    home: {
      "assets.yaml": RETRO_ASSETS,
      "ledger.jsonl": `${JSON.stringify({ ts: "2026-02-01T00:00:00+00:00", event: "complete", repo: "widget", ref: "x", role: "implementer", outcome: "done" })}\n`,
    },
    repos: [
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: { "deep/.keep": "" },
      },
    ],
    links: [["link", "target/deep"]],
  },
  {
    name: "R3 counterexample: simple symlink --repo link resolves to widget",
    args: () => ["p.md", "a", "--state", "blocked", "--repo", "link", ...NOW],
    files: { "p.md": BASE },
    home: { "assets.yaml": ASSETS, "ledger.jsonl": "" },
    repos: [
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: { "deep/.keep": "" },
      },
    ],
    links: [["link", "target/deep"]],
  },
  {
    name: "R3: --repo link/.. loads policy from real target (target/AGENTS.md Board defers)",
    args: () => ["p.md", "a", "--state", "pending", "--repo", "link/..", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: {
          "AGENTS.md": '## Orchestration\n\n- Board: {"state_prefixes":{"pending":["todo"]}}\n',
          "deep/.keep": "",
        },
      },
    ],
    links: [["link", "target/deep"]],
    defers: true,
    reason: "Board",
  },
  // --- #3872 F1: fallback git root uses lexical dir, direct policy check uses physical policyDir ---
  {
    name: "F1: --repo link/../sub falls back to lexical git root (work/AGENTS.md Board defers)",
    args: () => ["p.md", "a", "--state", "pending", "--repo", "link/../sub", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: ".",
        git: "https://github.com/acme/work.git",
        files: {
          "AGENTS.md": '## Orchestration\n\n- Board: {"state_prefixes":{"pending":["todo"]}}\n',
          "sub/.keep": "",
        },
      },
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: {
          "deep/.keep": "",
          "sub/.keep": "",
        },
      },
    ],
    links: [["link", "target/deep"]],
    defers: true,
    reason: "Board",
  },
  {
    name: "F1 counterexample: --repo link/../sub uses physical policyDir when target/sub has Board",
    args: () => ["p.md", "a", "--state", "pending", "--repo", "link/../sub", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: ".",
        git: "https://github.com/acme/work.git",
        files: { "sub/.keep": "" },
      },
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: {
          "deep/.keep": "",
          "sub/AGENTS.md": '## Orchestration\n\n- Board: {"state_prefixes":{"pending":["alt"]}}\n',
        },
      },
    ],
    links: [["link", "target/deep"]],
    defers: true,
    reason: "Board",
  },
  {
    name: "F1 edge: --repo link/../sub when work/sub is missing defers cleanly with 0 writes",
    args: () => ["p.md", "a", "--state", "pending", "--repo", "link/../sub", ...NOW],
    files: { "p.md": BASE },
    repos: [
      {
        path: ".",
        git: "https://github.com/acme/work.git",
        files: {
          "AGENTS.md": '## Orchestration\n\n- Board: {"state_prefixes":{"pending":["todo"]}}\n',
        },
      },
      {
        path: "target",
        git: "https://github.com/acme/widget.git",
        files: {
          "deep/.keep": "",
          "sub/.keep": "",
        },
      },
    ],
    links: [["link", "target/deep"]],
    defers: true,
    reason: "realpath",
  },
];

for (const c of cases) {
  await test(c.name, { timeout: 10000 }, () => {
    const [box, refBox] = [build(c), build(c)];
    try {
      const tsArgs = c.args(box);
      const pyArgs = c.args(refBox);
      if (c.defers === true) {
        const before = [tree(box.home), tree(box.work)];
        const res = guardDefer(["item", ...tsArgs], () => runPlansItem(tsArgs, envOf(box, c)));
        assert.equal(res.status, "defer", JSON.stringify(res));
        if (c.reason !== undefined)
          assert.ok(JSON.stringify(res).includes(c.reason), JSON.stringify(res));
        assert.deepEqual([tree(box.home), tree(box.work)], before);
        return;
      }
      const py = oracleRun(pyArgs, c, refBox);
      const ts = guardDefer(["item", ...tsArgs], () => runPlansItem(tsArgs, envOf(box, c)));
      assert.equal(ts.status, "handled", JSON.stringify(ts));
      const same = (text: string, b: Box): string => text.replaceAll(b.work, "<work>");
      assert.equal(same(ts.stdout, box), same(py.stdout, refBox));
      assert.equal(ts.exitCode, py.status, `${py.stdout}\n${py.stderr}`);
      assert.equal(ts.stderr, py.stderr);
      assert.deepEqual(tree(box.work), tree(refBox.work));
      assert.deepEqual(tree(box.home), tree(refBox.home));
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
      rmSync(refBox.dir, { recursive: true, force: true });
    }
  });
}
