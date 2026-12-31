import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";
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
  archivedLedger?: string;
  nudges?: string;
  forgeLock?: string;
  nudgesKind?: "dir" | "symlink";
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
    if (fixture.forgeLock !== undefined)
      writeFileSync(join(home, ".forge-states.json.lock.sqlite"), fixture.forgeLock, {
        mode: 0o600,
      });
    if (fixture.ledger !== undefined) writeFileSync(join(home, "ledger.jsonl"), fixture.ledger);
    if (fixture.archivedLedger !== undefined)
      writeFileSync(join(home, "ledger.jsonl.archive-0000000000000001"), fixture.archivedLedger);
    if (fixture.nudgesKind === "dir") mkdirSync(join(home, "plans", ".board-nudges.json"));
    else if (fixture.nudgesKind === "symlink") {
      const target = join(home, "nudges-target.json");
      writeFileSync(target, fixture.nudges ?? '{"days":{}}\n');
      symlinkSync(target, join(home, "plans", ".board-nudges.json"));
    } else if (fixture.nudges !== undefined)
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
    const before = tree(tsBox.box);
    const tsRes = guardDefer(["board", ...args], () =>
      runBoard(args, {
        cwd: tsBox.work,
        assetsPath: tsBox.assetsPath,
        home: tsBox.home,
        env: { ...tsBox.env, AO_ALLOW_PYTHON: "0" },
      }),
    );
    if (tsRes.status === "defer") assert.deepEqual(tree(tsBox.box), before);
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
      tsNudges:
        fixture.nudgesKind !== undefined
          ? undefined
          : readOpt(join(tsBox.home, "plans", ".board-nudges.json")),
      pyNudges:
        fixture.nudgesKind !== undefined
          ? undefined
          : readOpt(join(pyBox.home, "plans", ".board-nudges.json")),
      tsLockExists: existsSync(join(tsBox.home, ".forge-states.json.lock.sqlite")),
      pyLockExists: existsSync(join(pyBox.home, ".forge-states.json.lock.sqlite")),
      tsPublish: readOpt(join(tsBox.work, "out.json")),
      pyPublish: readOpt(join(pyBox.work, "out.json")),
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

void test("publish preflights escaped decision metadata before a reconciliation lock", () => {
  const text = plan("acme/widgets", [row("a", "pending", "#1")])
    .replace("Updated |", "Decisions |")
    .replace("#1 | no |  |", '#1 | no | [{"at":"now","text":"ok","meta":"\\ud800"}] |');
  const res = runPair(["--reconcile", "--publish", "out.json", "--now", NOW], {
    assets: "version: 1\n",
    plans: { "a.md": text },
    gh: ghStub("process.exit(1);"),
  });
  assert.deepEqual(res.tsRes, { status: "defer", reason: "decision entry needs Python" });
  assert.equal(res.tsCache, undefined);
  assert.equal(res.tsLockExists, false);
});

void test("reconcile reads a Unicode-padded repository before caching issue flow", () => {
  const res = runPair(["--reconcile", "--now", NOW], {
    assets: "version: 1\n",
    plans: { "a.md": plan("acme/widgets\u00a0", [row("a", "pending", "#1")]) },
    gh: ghStub("process.exit(1);"),
  });
  assert.equal(res.tsRes.status, "handled");
  assert.equal(
    res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
    res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
  );
  assert.ok(res.tsRes.stdout.includes("issue flow github.com/acme/widgets"));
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
      name: "attributable friction ledger row",
      args: ["--reconcile", "--now", NOW],
      fixture: {
        assets: "version: 1\n",
        ledger: '{"ts":"2026-03-19T00:00:00+00:00","event":"friction","signature":"sig-1"}\n',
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

const ALPHA = { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) };
const openStates = (created: string): string => `
  console.log(JSON.stringify({ data: { repository: {
    r1: { issueState: "OPEN", createdAt: "${created}", body: "" },
  }}}));`;
const flowReply = (created: string): string => `
  console.log(JSON.stringify({ data: {
    repository: { openIssues: { totalCount: 1 } },
    search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
      { __typename: "Issue", number: 1, state: "OPEN", createdAt: "${created}", closedAt: null, body: "", labels: { nodes: [] } },
    ] },
  }}));`;
const forge = (states: string, flow = "process.exit(1);"): string =>
  ghStub(`if (q.includes("issueOrPullRequest")) {${states}}
else if (q.includes("ISSUE_ADVANCED")) {${flow}}
else process.exit(1);`);

/** A defer leaves the fixture as it was, so the router can hand the run to Python. */
function assertCleanDefer(args: string[], fixture: Fixture, name: string): void {
  const res = runPair(args, fixture);
  assert.equal(res.tsRes.status, "defer", name);
  assert.equal(res.pyRes.status, 0, `${name}: Python answers`);
  assert.equal(res.tsCache, fixture.cache, `${name}: cache must not be written`);
  assert.equal(res.tsLockExists, false, `${name}: lock file must not be created`);
}

void test("reconciliation defers on forge evidence in a ledger archive without assets", () => {
  const repos = ["example/alpha", "example/beta", "example/gamma", "example/delta"];
  const res = runPair(["--reconcile", "--now", NOW], {
    plans: Object.fromEntries(
      repos.map((repo, i) => [`plan-${i}.md`, plan(repo, [row("a1", "pending", "")])]),
    ),
    archivedLedger:
      JSON.stringify({
        ts: "2026-03-19T00:00:00+00:00",
        event: "friction",
        signature: "synthetic-signal",
        issue: "example/alpha#42",
      }) + "\n",
  });
  assert.equal(res.pyRes.status, 0, res.pyRes.stderr);
  assert.deepEqual(
    res.pyRes.stdout
      .split("\n")
      .filter((line) => line.startsWith("note: forge reconciliation incomplete for ")),
    [...repos.sort(), "example/alpha#42"].map(
      (ref) => `note: forge reconciliation incomplete for ${ref}`,
    ),
  );
  assert.deepEqual(res.tsRes, {
    status: "defer",
    reason: "board reconciliation of ledger segments without assets needs Python",
  });
});

function assertParity(args: string[], fixture: Fixture, name: string) {
  const res = runPair(args, fixture);
  assert.equal(res.tsRes.status, "handled", name);
  assert.equal(res.tsRes.exitCode, res.pyRes.status, name);
  assert.equal(
    res.tsRes.stdout.replaceAll(res.tsHome, "<HOME>"),
    res.pyRes.stdout.replaceAll(res.pyHome, "<HOME>"),
    name,
  );
  assert.equal(res.tsRes.stderr, res.pyRes.stderr, name);
  assert.equal(res.tsCache, res.pyCache, name);
  assert.equal(res.tsNudges, res.pyNudges, name);
  assert.equal(
    res.tsPublish?.replaceAll(res.tsHome, "<HOME>"),
    res.pyPublish?.replaceAll(res.pyHome, "<HOME>"),
    name,
  );
  return res.pyRes.stdout;
}

void test("reconciliation renders old plan ages after writing the cache", () => {
  assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      mtime: new Date("2020-01-01T00:00:00Z"),
      plans: { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")]) },
    },
    "old plan",
  );
});

void test("cached Unicode priorities match Python across reconciliation writes", () => {
  const seeded = (repo: string) =>
    JSON.stringify({
      _board_issue_flow: {
        [`github.com/${repo}`]: {
          days: 7,
          ts: "2026-03-20T11:55:00+00:00",
          summary: { totals: { opened: 1 }, priorities: { PÉ: { opened: 1 } }, streak: 0 },
        },
      },
    });
  assertParity(
    ["--reconcile", "--now", NOW],
    { assets: "version: 1\n", cache: seeded("acme/widgets"), plans: ALPHA },
    "after forge states",
  );
  assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      cache: seeded("zeta/widgets"),
      plans: { "a.md": plan("acme/widgets", []), "z.md": plan("zeta/widgets", []) },
    },
    "after another repository's backoff",
  );
});

void test("board --reconcile --nudge matches Python without assets", () => {
  assertParity(
    ["--reconcile", "--nudge", "--now", NOW],
    {
      plans: {
        "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: owner-1"),
      },
      gh: forge(`console.log(JSON.stringify({ data: { repository: {
        r1: { issueState: "CLOSED", createdAt: "2026-03-01T00:00:00Z", body: "" } } } }));`),
    },
    "no assets",
  );
});

void test("ledger rows the reconciliation reads defer", () => {
  for (const [name, extra] of [
    ["gate issue", '"event":"gate","issue":"acme/widgets#3"'],
    ["dispatch issue", '"event":"dispatch","issue":"acme/widgets#3"'],
    ["select signature", '"event":"select","signature":"sig-1"'],
  ] as const)
    assertCleanDefer(
      ["--reconcile", "--now", NOW],
      {
        assets: "version: 1\n",
        ledger: `{"ts":"2026-03-19T00:00:00+00:00",${extra}}\n`,
        plans: ALPHA,
      },
      name,
    );
});

void test("quiet follows the ranking: offsets Python reads, no pull request URLs", () => {
  const offset = assertParity(
    ["--reconcile", "--now", NOW],
    { assets: "version: 1\n", plans: ALPHA, gh: forge(openStates("2026-03-01T00:00:00+0000")) },
    "+0000 offset",
  );
  assert.ok(offset.includes("quiet: acme/widgets#1"));
  const pull = assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      plans: {
        "a.md": plan("acme/widgets", [
          row("a1", "pending", "https://github.com/acme/widgets/pull/1"),
        ]),
      },
      gh: forge(openStates("2026-03-01T00:00:00Z")),
    },
    "pull URL",
  );
  assert.ok(!pull.includes("quiet:"));
});

void test("a flow reply only Python reads defers instead of caching a failure", () => {
  assertCleanDefer(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      plans: ALPHA,
      gh: forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-19T11:00:00+0000")),
    },
    "+0000 in the flow reply",
  );
});

const signatureIssue = (lines: string): string =>
  ghStub(`if (q.includes("issueOrPullRequest")) {${openStates("2026-03-01T00:00:00Z")}}
else if (q.includes("states:OPEN")) {
  console.log(JSON.stringify({ data: { repository: { issues: {
    nodes: [{ number: 2, issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z",
      body: ${JSON.stringify(`<!-- orch:friction-signature board:review:sample -->\n${lines}`)} }],
    pageInfo: { hasNextPage: false, endCursor: null },
  }}}}));
} else process.exit(1);`);

const FORGE_ARGS = ["--reconcile", "--forge-repo", "acme/widgets", "--now", NOW];

void test("a signature body only Python reads defers before any write", () => {
  assertCleanDefer(
    FORGE_ARGS,
    {
      assets: "version: 1\n",
      plans: ALPHA,
      gh: signatureIssue("Pr\u0131ority: P1\nPr\u0131ority: P2"),
    },
    "Unicode issue field label",
  );
});

void test("an ISO basic cached date defers for blocked and pending rows alike", () => {
  const cache = JSON.stringify({
    "acme/widgets": {
      "1": { state: "open", created_at: "20260301T000000Z", ts: "2026-03-20T11:55:00+00:00" },
    },
  });
  for (const state of ["blocked", "pending"])
    assertCleanDefer(
      ["--reconcile", "--now", NOW],
      {
        assets: "version: 1\n",
        cache,
        plans: { "a.md": plan("acme/widgets", [row("a1", state, "#1")]) },
      },
      state,
    );
});

void test("quiet includes issues the reconciliation links by signature", () => {
  for (const [name, lines, quiet] of [
    ["filed priority", "Priority: P1", "quiet: acme/widgets#2, acme/widgets#1"],
    ["no priority", "", "quiet: acme/widgets#1, acme/widgets#2"],
    ["skill reach", "Reach: skill", "quiet: acme/widgets#2, acme/widgets#1"],
  ] as const) {
    const out = assertParity(
      FORGE_ARGS,
      { assets: "version: 1\n", plans: ALPHA, gh: signatureIssue(lines) },
      name,
    );
    assert.ok(out.includes(`${quiet}\n`), `${name}: ${out}`);
  }
});

void test("quiet leaves out repositories other than --forge-repo", () => {
  const out = assertParity(
    FORGE_ARGS,
    {
      assets: "version: 1\n",
      plans: { ...ALPHA, "z.md": plan("zeta/widgets", [row("z1", "pending", "#1")]) },
      gh: forge(openStates("2026-03-01T00:00:00Z")).replace(
        "else process.exit(1);",
        `else if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: { repository: {
          issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
        else process.exit(1);`,
      ),
    },
    "other repository",
  );
  assert.ok(out.includes("quiet: acme/widgets#1\n"), out);
});

const seen = (created: string, ts = "2026-03-20T11:55:00+00:00") => ({
  state: "open",
  created_at: created,
  ts,
});

void test("a signature issue outside the plans with a stamp only Python reads defers", () => {
  const cache = JSON.stringify({
    "other/widgets2": {
      "2": {
        ...seen("2026-03-01T00:00:00Z", "20260320T115500Z"),
        signatures: ["board:review:sample"],
      },
    },
  });
  assertCleanDefer(
    ["--reconcile", "--now", NOW],
    { assets: "version: 1\n", cache, plans: ALPHA, gh: forge(openStates("2026-03-01T00:00:00Z")) },
    "ISO basic observation time",
  );
});

void test("a citation in a blocked row weighs an existing candidate and adds none", () => {
  const cache = JSON.stringify({
    "acme/widgets": {
      "1": seen("2026-03-01T00:00:00Z"),
      "2": seen("2026-03-01T00:00:00Z"),
    },
  });
  const waiting = "| b1 | Item b1 | blocked |  | no |  | Waiting on #2 |";
  const noted = (rows: string[]) =>
    plan("acme/widgets", [waiting, ...rows.map((r) => `${r}  |`)])
      .replace("| Updated |", "| Updated | Note |")
      .replace("| --- |\n", "| --- | --- |\n");
  const alone = assertParity(
    ["--reconcile", "--now", NOW],
    { assets: "version: 1\n", cache, plans: { "a.md": noted([]) } },
    "citation alone",
  );
  assert.ok(!alone.includes("quiet:"), alone);
  const weighed = assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      cache,
      plans: { "a.md": noted([row("a1", "pending", "#1"), row("a2", "pending", "#2")]) },
    },
    "citation of a candidate",
  );
  assert.ok(weighed.includes("quiet: acme/widgets#2, acme/widgets#1\n"), weighed);
});

void test("a dated ledger row that names an issue by ref defers", () => {
  const cache = JSON.stringify({
    "acme/widgets": { "1": seen("2026-03-01T00:00:00Z"), "2": seen("2026-03-01T00:00:00Z") },
  });
  const plans = {
    "a.md": plan("acme/widgets", [row("a1", "pending", "#1"), row("a2", "pending", "#2")]),
  };
  for (const [name, extra] of [
    [
      "review round",
      '"event":"review-round","ref":"#2","repo":"acme/widgets","thread":"reviewer","run_id":"r","result":"clean"',
    ],
    ["escalation", '"event":"escalate","ref":"acme/widgets#2","repo":"acme/widgets"'],
  ] as const)
    assertCleanDefer(
      ["--reconcile", "--now", NOW],
      {
        assets: "version: 1\n",
        cache,
        plans,
        ledger: `{"ts":"2026-03-20T11:55:00+00:00",${extra}}\n`,
      },
      name,
    );
});

void test("friction naming nothing does not turn a reconciliation into a ranking", () => {
  const ledger = '{"ts":"2026-03-19T00:00:00+00:00","event":"friction","kind":"x"}\n';
  for (const [name, plans] of [
    ["with plans", ALPHA],
    ["without plans", undefined],
  ] as const)
    assertParity(
      ["--reconcile", "--now", NOW],
      {
        assets: "version: 1\n",
        ledger,
        ...(plans === undefined ? {} : { plans }),
        gh: forge(openStates("2026-03-01T00:00:00Z")),
      },
      name,
    );
});

void test("reconcile on a stale owned plan without lagging rows matches Python nudge offers", () => {
  assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      mtime: new Date("2026-03-01T00:00:00Z"),
      plans: {
        "alpha.md": plan("acme/widgets", [row("a1", "in progress", "")], "- Owner thread: owner-1"),
      },
    },
    "stale owned plan with no lagging rows",
  );
});

void test("reconcile with existing nudge state matches Python", () => {
  assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      nudges: '{"days":{}}\n',
      plans: {
        "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: t-1"),
      },
    },
    "empty nudge state with owned plan",
  );
  assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      mtime: new Date("2026-03-01T00:00:00Z"),
      nudges: '{"days":{"alpha":"2026-03-19"}}\n',
      plans: {
        "alpha.md": plan("acme/widgets", [row("a1", "in progress", "")], "- Owner thread: owner-1"),
      },
    },
    "already claimed nudge state suppresses stale offer",
  );
});

void test("reconcile defers before writing forge cache when nudge state cannot be read natively", () => {
  const owned = {
    "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: owner-1"),
  };
  const gh = forge(openStates("2026-03-01T00:00:00Z"));
  for (const [name, extra] of [
    ["non-integer float", { nudges: '{"days":{},"x":1.5}\n' }],
    ["directory", { nudgesKind: "dir" as const }],
    ["symlink", { nudgesKind: "symlink" as const }],
  ] as const) {
    const res = runPair(["--reconcile", "--now", NOW], {
      assets: "version: 1\n",
      plans: owned,
      gh,
      ...extra,
    });
    assert.equal(res.tsRes.status, "defer", name);
    assert.equal(res.tsCache, undefined, `${name}: cache must not be written`);
    assert.equal(res.tsLockExists, false, `${name}: lock file must not be created`);
  }
});

void test("reconcile matches Python note order when nudge state is corrupt", () => {
  const gh = ghStub(`
if (q.includes("issueOrPullRequest")) {
  console.log(JSON.stringify({ data: { repository: {
    r1: { issueState: "OPEN", createdAt: "2026-03-01T00:00:00Z", body: "" },
  }}}));
} else {
  process.exit(1);
}
`);
  const out = assertParity(
    ["--reconcile", "--now", NOW],
    {
      assets: "version: 1\n",
      mtime: new Date("2026-03-01T00:00:00Z"),
      nudges: "{not json",
      plans: {
        "a.md": plan(
          "acme/widgets",
          [row("a1", "done", "#1"), row("a2", "pending", "#99")],
          "- Owner thread: owner-1",
        ),
      },
      gh,
    },
    "forge note then nudge note then open-done advisory",
  );
  const forgeAt = out.indexOf("note: forge reconciliation incomplete");
  const nudgeAt = out.indexOf("note: board nudge state unreadable");
  const openAt = out.indexOf("note: advisory: a done item a1 has open");
  assert.ok(forgeAt >= 0 && nudgeAt > forgeAt && openAt > nudgeAt, out);
});

void test("JSON reconciliation projects lagging rows and includes them in exceptions", () => {
  const closed = openStates("2026-03-01T00:00:00Z").replace("OPEN", "CLOSED");
  assertParity(
    ["--json", "--exceptions", "--reconcile", "--now", NOW],
    { assets: "version: 1\n", plans: ALPHA, gh: forge(closed) },
    "JSON lag",
  );
});

void test("JSON reconciliation claims a daily nudge for a lagging plan", () => {
  const closed = openStates("2026-03-01T00:00:00Z").replace("OPEN", "CLOSED");
  assertParity(
    ["--json", "--reconcile", "--nudge", "--now", NOW],
    {
      assets: "version: 1\n",
      plans: { "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: t-1") },
      gh: forge(closed),
    },
    "JSON lag nudge",
  );
});

const PREFERENCE = "version: 1\npreferences: {board: {reconcile: true}}\n";

void test("board reconciliation preference matches Python for text, owner, acknowledgement and JSON", () => {
  const gh = forge(openStates("2026-03-01T00:00:00Z"), flowReply("2026-03-19T11:00:00Z"));
  const plans = {
    "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: t-1"),
    "b.md": plan("other/widgets", [row("b1", "pending", "")], "- Owner thread: t-2"),
  };
  for (const args of [
    [],
    ["--full"],
    ["--mine", "t-1"],
    ["--mine", "t-1", "--ack-version", "0.0.1"],
    ["--json"],
    ["--json", "--exceptions"],
    ["--json", "--mine", "t-1"],
    ["--forge-repo", "acme/widgets"],
    ["--publish", "out.json"],
  ]) {
    assertParity([...args, "--now", NOW], { assets: PREFERENCE, plans, gh }, args.join(" "));
  }
});

void test("preference-driven lag nudges preserve the implicit reconcile flag and write Python's state", () => {
  const gh = forge(openStates("2026-03-01T00:00:00Z").replace("OPEN", "CLOSED"));
  const plans = {
    "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: t-1"),
  };
  const fixture = { assets: PREFERENCE, plans, gh };
  const offer = assertParity(["--mine", "t-1", "--now", NOW], fixture, "offer");
  assert.ok(offer.includes("claim nudges with orch.py board --nudge --mine t-1"));
  assertParity(["--nudge", "--now", NOW], fixture, "claim");
  assertParity(["--json", "--nudge", "--now", NOW], fixture, "JSON claim");
});

void test("a fresh state hit and a failed forge lookup preserve Python's lock and cache", () => {
  const cache = JSON.stringify({
    "acme/widgets": { "1": { state: "open", ts: NOW, created_at: "2026-03-01T00:00:00Z" } },
    _board_issue_flow: { "github.com/acme/widgets": { failed: true, adapter: null, ts: NOW } },
  });
  for (const value of [cache, undefined]) {
    const res = runPair(["--now", NOW], {
      assets: PREFERENCE,
      plans: ALPHA,
      ...(value === undefined ? {} : { cache: value }),
    });
    assert.equal(res.tsRes.status, "handled");
    assert.equal(res.tsCache, res.pyCache);
    assert.equal(res.pyLockExists, true);
    assert.equal(res.tsLockExists, res.pyLockExists);
    assert.equal(res.tsRes.stdout, res.pyRes.stdout);
  }
});

void test("unmodelled reconcile preferences and ranking inputs defer without filesystem changes", () => {
  for (const value of ['"true"', "1", "[true]", "{enabled: true}"]) {
    const res = runPair(["--nudge", "--now", NOW], {
      assets: PREFERENCE.replace("true", value),
      plans: ALPHA,
    });
    assert.deepEqual(res.tsRes, { status: "defer", reason: "board.reconcile needs Python" });
  }
  assertCleanDefer(
    ["--json", "--now", NOW],
    {
      assets: PREFERENCE,
      cache:
        '{"acme/widgets":{"1":{"state":"open","ts":"2026-03-20T11:55:00Z","created_at":"20260301T000000Z"}}}',
      plans: ALPHA,
    },
    "unmodelled ranking date after forge-state preparation",
  );
  assertCleanDefer(
    ["--now", NOW],
    {
      assets: PREFERENCE,
      plans: ALPHA,
      ledger: JSON.stringify({ event: "friction", ts: NOW, issue: "acme/widgets#1" }) + "\n",
    },
    "ledger issue reconciliation",
  );
});

void test("a corrupt permanent forge lock defers before a preference-based claim", () => {
  const res = runPair(["--nudge", "--now", NOW], {
    assets: PREFERENCE,
    plans: {
      "a.md": plan("acme/widgets", [row("a1", "pending", "#1")], "- Owner thread: t-1"),
    },
    forgeLock: "not a database",
    mtime: new Date("2026-03-01T00:00:00Z"),
  });
  assert.deepEqual(res.tsRes, { status: "defer", reason: "forge cache lock needs Python" });
});

for (const scenario of ["expired", "reopened", "open"] as const) {
  void test(`ranking retains reconciled row status: ${scenario}`, () => {
    const reopened = scenario === "reopened";
    const created = "2026-03-01T00:00:00Z";
    const fixture = {
      assets: reopened
        ? PREFERENCE
        : PREFERENCE.replace("true", "true, forge_cache_ttl_seconds: 0"),
      plans: {
        "a.md": plan(
          "acme/widgets",
          [row("a", reopened ? "in progress" : "pending", "#9")],
          "- Owner thread: t-1",
        ),
      },
      cache: JSON.stringify({
        "acme/widgets": {
          "9": {
            state: reopened ? "closed" : "open",
            ts: "2026-03-20T11:59:00+00:00",
            created_at: created,
            priority_fields: { priority: "p1" },
          },
        },
      }),
      gh: reopened
        ? signatureIssue("Priority: P1").replace("number: 2", "number: 9")
        : forge(
            openStates(created)
              .replace("r1:", "r9:")
              .replace("OPEN", scenario === "open" ? "OPEN" : "CLOSED"),
          ),
    };
    const base = reopened ? ["--forge-repo", "acme/widgets"] : [];
    if (reopened) {
      assertParity(FORGE_ARGS, fixture, "explicit with preference");
      assertParity(FORGE_ARGS, { ...fixture, assets: "version: 1\n" }, "explicit alone");
    }
    for (const flags of [["--mine", "t-1"], [], ["--json"]]) {
      const out = assertParity([...base, ...flags, "--now", NOW], fixture, scenario);
      if (flags.includes("--mine")) assert.equal(out.includes("backlog: #9:"), scenario === "open");
    }
  });
}
