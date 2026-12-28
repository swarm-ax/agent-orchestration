import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runBoard } from "./entry.ts";

const orch = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const NOW = "2026-03-20T12:00:00+00:00";
const MTIME = new Date("2026-03-20T11:00:00Z");

const plan = (repo: string, rows: string[], header = ""): string =>
  [
    "# Plan",
    "",
    ...(repo === "" ? [] : [`Repo: ${repo}`, ""]),
    "## Current state",
    "",
    ...(header === "" ? [] : [header, ""]),
    "### Items",
    "",
    "| ID | Item | State | PR / issue | Needs owner | Updated |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");

const row = (id: string, state: string, ref: string, updated = ""): string =>
  `| ${id} | Item ${id} | ${state} | ${ref} | no | ${updated} |`;

const ghStub = (body: string): string =>
  `#!/usr/bin/env node\nconst args = process.argv.slice(2);\nconst q = (args.find((a) => a.startsWith("query=")) || "").slice(6);\n${body}\n`;

type Fixture = {
  plans?: Record<string, string>;
  assets?: string;
  cache?: string;
  ledger?: string;
  nudges?: string;
  gh?: string;
  mtime?: Date;
  env?: Record<string, string>;
};

function runPair(args: string[], fixture: Fixture) {
  const mk = (tag: string) => {
    const box = mkdtempSync(join(tmpdir(), `board-rec-${tag}-`));
    const home = join(box, "home");
    const work = join(box, "work");
    const bin = join(box, "bin");
    mkdirSync(join(home, "plans"), { recursive: true });
    mkdirSync(work);
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), fixture.gh ?? "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    chmodSync(join(bin, "gh"), 0o755);
    const assetsPath = join(home, "assets.yaml");
    if (fixture.assets !== undefined) writeFileSync(assetsPath, fixture.assets);
    if (fixture.cache !== undefined) writeFileSync(join(home, ".forge-states.json"), fixture.cache);
    if (fixture.ledger !== undefined) writeFileSync(join(home, "ledger.jsonl"), fixture.ledger);
    if (fixture.nudges !== undefined)
      writeFileSync(join(home, "plans", ".board-nudges.json"), fixture.nudges);
    for (const [name, text] of Object.entries(fixture.plans ?? {})) {
      const p = join(home, "plans", name);
      writeFileSync(p, text);
      const m = fixture.mtime ?? MTIME;
      utimesSync(p, m, m);
    }
    const env = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      LANG: "C.UTF-8",
      ...fixture.env,
    };
    return { box, home, work, assetsPath, env };
  };
  const tsBox = mk("ts");
  const pyBox = mk("py");
  try {
    const tsRes = guardDefer(["board", ...args], () =>
      runBoard(args, {
        cwd: tsBox.work,
        assetsPath: tsBox.assetsPath,
        home: tsBox.home,
        env: tsBox.env,
      }),
    );
    const pyRes = spawnSync("python3", ["-I", orch, "board", ...args], {
      cwd: pyBox.work,
      encoding: "utf8",
      env: {
        ...pyBox.env,
        AGENT_ORCHESTRATION_ASSETS: pyBox.assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
      },
    });
    const readOpt = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);
    return {
      tsRes,
      pyRes,
      tsCache: readOpt(join(tsBox.home, ".forge-states.json")),
      pyCache: readOpt(join(pyBox.home, ".forge-states.json")),
      tsLockExists: existsSync(join(tsBox.home, ".forge-states.json.lock.sqlite")),
      tsHome: tsBox.home,
      pyHome: pyBox.home,
    };
  } finally {
    rmSync(tsBox.box, { recursive: true, force: true });
    rmSync(pyBox.box, { recursive: true, force: true });
  }
}

void test("board --reconcile matches Python on lagging, open-done, quiet, signatures and live issue flow", () => {
  const gh = ghStub(`
if (q.includes("issueOrPullRequest")) {
  console.log(JSON.stringify({ data: { repository: {
    r1: { issueState: "CLOSED", createdAt: "2026-03-01T00:00:00Z", body: "" },
    r2: { issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z", body: "Priority: P1" },
    r3: { issueState: "OPEN", createdAt: "2026-03-19T00:00:00Z", body: "" },
  }}}));
} else if (q.includes("ISSUE_ADVANCED")) {
  console.log(JSON.stringify({ data: {
    repository: { openIssues: { totalCount: 2 } },
    search: {
      issueCount: 3,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        { __typename: "Issue", number: 1, state: "CLOSED", createdAt: "2026-03-15T10:00:00Z", closedAt: "2026-03-16T10:00:00Z", body: "", labels: { nodes: [] } },
        { __typename: "Issue", number: 2, state: "OPEN", createdAt: "2026-03-18T10:00:00Z", closedAt: null, body: "Priority: P1", labels: { nodes: [] } },
        { __typename: "Issue", number: 3, state: "OPEN", createdAt: "2026-03-19T10:00:00Z", closedAt: null, body: "", labels: { nodes: [{ name: "P2" }] } },
      ],
    },
  }}));
} else if (q.includes("states:OPEN")) {
  console.log(JSON.stringify({ data: { repository: { issues: {
    nodes: [
      { number: 2, issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z", body: "<!-- orch:friction-signature sig-a -->\\nPriority: P1" },
    ],
    pageInfo: { hasNextPage: false, endCursor: null },
  }}}}));
} else {
  process.exit(1);
}
`);
  const res = runPair(["--reconcile", "--forge-repo", "acme/widgets", "--now", NOW], {
    assets: "version: 1\n",
    plans: {
      "alpha.md": plan(
        "acme/widgets",
        [
          row("a1", "in progress", "#1"),
          row("a2", "pending", "#2"),
          row("a3", "done", "#3", "2026-03-01T00:00:00Z"),
        ],
        "- Owner thread: owner-1",
      ),
    },
    gh,
  });
  assert.equal(res.tsRes.status, "handled");
  assert.equal(res.tsRes.exitCode, res.pyRes.status);
  assert.equal(
    res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
    res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
  );
  assert.equal(res.tsRes.stderr, res.pyRes.stderr);
  assert.deepEqual(JSON.parse(res.tsCache ?? "null"), JSON.parse(res.pyCache ?? "null"));
  assert.equal(res.tsCache, res.pyCache);
});

void test("board --reconcile refuses invalid --forge-repo with exact Python parity", () => {
  const res = runPair(["--reconcile", "--forge-repo", "not a repo", "--now", NOW], {
    assets: "version: 1\n",
  });
  assert.equal(res.tsRes.status, "handled");
  assert.equal(res.tsRes.exitCode, 1);
  assert.equal(res.tsRes.stdout, res.pyRes.stdout);
  assert.equal(res.tsRes.stderr, res.pyRes.stderr);
  assert.equal(res.tsCache, undefined);
  assert.equal(res.tsLockExists, false);
});

void test("board --reconcile defers cleanly before any write or lock on unsupported inputs", () => {
  const cases: { name: string; args: string[]; fixture: Fixture }[] = [
    {
      name: "corrupt forge cache",
      args: ["--reconcile", "--now", NOW],
      fixture: {
        assets: "version: 1\n",
        cache: "{not json",
        plans: { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) },
      },
    },
    {
      name: "observer cache env set",
      args: ["--reconcile", "--now", NOW],
      fixture: {
        assets: "version: 1\n",
        plans: { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) },
        env: { AO_FORGE_OBSERVER_CACHE: "/tmp/obs.json" },
      },
    },
    {
      name: "existing nudge state with owned plan",
      args: ["--reconcile", "--now", NOW],
      fixture: {
        assets: "version: 1\n",
        nudges: '{"days":{}}\n',
        plans: {
          "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: t-1"),
        },
      },
    },
    {
      name: "attributable friction ledger row",
      args: ["--reconcile", "--now", NOW],
      fixture: {
        assets: "version: 1\n",
        ledger: '{"ts":"2026-03-19T00:00:00+00:00","event":"friction","signature":"sig-1"}\n',
        plans: { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) },
      },
    },
    {
      name: "very old plan age >= 1e4 hours",
      args: ["--reconcile", "--now", NOW],
      fixture: {
        assets: "version: 1\n",
        mtime: new Date("2020-01-01T00:00:00Z"),
        plans: { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) },
      },
    },
    {
      name: "reconcile with --json",
      args: ["--reconcile", "--json", "--now", NOW],
      fixture: {
        assets: "version: 1\n",
        plans: { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) },
      },
    },
  ];
  for (const c of cases) {
    const res = runPair(c.args, c.fixture);
    assert.equal(res.tsRes.status, "defer", c.name);
    assert.equal(res.tsCache, c.fixture.cache, `${c.name}: cache must not be written`);
    assert.equal(res.tsLockExists, false, `${c.name}: lock file must not be created`);
  }
});
