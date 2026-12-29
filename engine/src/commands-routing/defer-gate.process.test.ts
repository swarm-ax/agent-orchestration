// Differential parity of plain `defer` gate verdict against real `orch.py`.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { comparable, observe, tree } from "../slice-router/host-shape/tree.ts";
import { requestDigest } from "./defer-gate-digest.ts";
import {
  ASSETS,
  KNOWN,
  LOCAL,
  NOW,
  PAIR_CLAUDE,
  PAIR_CODEX,
  PAIR_SONNET,
  WORKER,
  makeSandbox,
  orch,
  readGates,
  readLedger,
  runPy,
  runTs,
  type Case,
} from "./defer-gate-fixture.process.test.ts";

const FOLLOWUP_ASSETS = `${ASSETS}followups:\n  - kind: resume\n    ref: old-item\n    needs: provider:codex/T3\n    recorded_at: 2026-12-20T00:00:00+00:00\n`;

void test("digest orders astral keys after BMP keys by Unicode code point", () => {
  const assets = new Map([
    [
      "preferences",
      new Map([
        ["𐀀", "astral"],
        ["", "bmp"],
      ]),
    ],
  ]);
  const python = spawnSync(
    "python3",
    [
      "-c",
      `import hashlib,json\nkeys = ${JSON.stringify("role complexity risk coordination available review_discovery implementer ui prefer_family fallback below_tier current phase ladder max_escalations fail_on_low exclude_provider exclude_model no_queue pool_busy pool_cap")}.split()\nx = {'assets': {'preferences': {'𐀀': 'astral', '': 'bmp'}}, 'models': None, 'request': dict.fromkeys(keys)}\nprint(hashlib.sha256(json.dumps(x, sort_keys=True, separators=(',', ':')).encode()).hexdigest())`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(python.status, 0, python.stderr);
  assert.equal(requestDigest(new Map(), assets, new Map(), false), python.stdout.trim());
});

void test("digest orders astral keys after BMP keys by Unicode code point", () => {
  const assets = new Map([
    [
      "preferences",
      new Map([
        ["𐀀", "astral"],
        ["", "bmp"],
      ]),
    ],
  ]);
  const python = spawnSync(
    "python3",
    [
      "-c",
      `import hashlib,json\nkeys = ${JSON.stringify("role complexity risk coordination available review_discovery implementer ui prefer_family fallback below_tier current phase ladder max_escalations fail_on_low exclude_provider exclude_model no_queue pool_busy pool_cap")}.split()\nx = {'assets': {'preferences': {'𐀀': 'astral', '': 'bmp'}}, 'models': None, 'request': dict.fromkeys(keys)}\nprint(hashlib.sha256(json.dumps(x, sort_keys=True, separators=(',', ':')).encode()).hexdigest())`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(python.status, 0, python.stderr);
  assert.equal(requestDigest(new Map(), assets, new Map(), false), python.stdout.trim());
});

const cases: (Case & { pythonExits?: readonly number[] })[] = [
  ...["codex=2", "fast=2", "CODEX=3"].map((busy) => ({
    name: "implementer alias with capped pool " + busy,
    assets: ASSETS + "    aliases: [fast]\n",
    args: [
      "--role",
      "implementer",
      "--ref",
      "github.com/acme/orchard#7",
      ...WORKER,
      "--available",
      "fast:gpt-6-2-sol",
      "--pool-busy",
      busy,
    ],
    defers: true,
    pythonSays: "do not defer",
  })),
  {
    name: "local catalog contributes its rated offer and integral decimal to the gate digest",
    args: ["--ref", "local", ...WORKER, "--available", "codex:local-quartz"],
    home: { "catalog.local.yaml": LOCAL, "plans/open.md": "# Open plan\n" },
    exit: 5,
  },
  {
    name: "pool cap replaces the selected offer with an equally eligible offer",
    args: ["--ref", "local", ...WORKER, "--available", KNOWN, "--pool-busy", "codex=2"],
    home: { "catalog.local.yaml": LOCAL },
    exit: 5,
  },
  {
    name: "pool busy below cap keeps exact digest and original selection",
    args: [
      "--ref",
      "local",
      ...WORKER,
      "--available",
      ` ${PAIR_CLAUDE}, ${PAIR_CODEX} `,
      "--pool-busy",
      " codex=1 ",
    ],
    exit: 5,
  },
  {
    name: "capped provider queues after selection notes and before the action",
    args: [
      "--ref",
      "local",
      ...WORKER,
      "--available",
      `${PAIR_CODEX},claude:unknown`,
      "--pool-busy",
      "codex=2,codex=3,codex=1",
    ],
    home: { "ledger.jsonl.gates.json": '{"bad":{"not":"valid"}}\n' },
    exit: 0,
    compareFiles: true,
  },
  {
    name: "reviewer pool cap defers before comparing fallback stages",
    args: [
      "--ref",
      "local",
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      ...WORKER,
      "--available",
      KNOWN,
      "--pool-busy",
      "codex=2",
    ],
    defers: true,
    pythonSays: "queue local",
  },
  {
    name: "local unrated entry cannot be offered in place of the bundled rated one",
    args: ["--ref", "local", ...WORKER, "--available", PAIR_CODEX],
    home: {
      "catalog.local.yaml": LOCAL.replace("local-quartz", "gpt-6-2-sol").replace(
        "estimated",
        "unrated",
      ),
    },
    defers: true,
    pythonSays: "unrated",
  },
  {
    name: "a paused row reached through its alternate ref falls back before writing",
    args: ["--ref", "alias-item", ...WORKER, "--available", KNOWN, "--pool-busy", "codex=2"],
    home: {
      "catalog.local.yaml": LOCAL,
      "plans/open.md":
        '# Open plan\n\n## Current state\n\n### Items\n\n| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| local | Title | pending | alias-item | no |\n\n<!-- orch:paused {"item local": "waiting"} -->\n',
    },
    defers: true,
    pythonSays: "until the owner resumes",
  },
  {
    name: "implementer default role dispatches and records defer hold",
    args: ["--ref", "PR-10", ...WORKER, "--available", KNOWN],
    exit: 5,
  },
  {
    name: "implementer explicit role dispatches and records defer hold",
    args: ["--ref", "PR-11", "--role", "implementer", ...WORKER, "--available", KNOWN],
    exit: 5,
  },
  {
    name: "implementer with explicit --repo, --assets, --ledger and --now",
    args: [
      "--ref",
      "PR-12",
      "--role",
      "implementer",
      ...WORKER,
      "--repo",
      "demo-app",
      "--available",
      KNOWN,
    ],
    withAssetsFlag: true,
    withLedgerFlag: true,
    exit: 5,
  },
  {
    name: "implementer without assets.yaml dispatches and writes gate index",
    args: ["--ref", "PR-13", "--role", "implementer", ...WORKER, "--available", KNOWN],
    assets: null,
    exit: 5,
  },
  {
    name: "implementer with @file discovery input",
    args: ["--ref", "PR-14", "--role", "implementer", ...WORKER, "--available", "@pairs.txt"],
    files: { "pairs.txt": `${KNOWN}\n` },
    exit: 5,
  },
  {
    name: "reviewer explicit stage 1 (different family)",
    args: [
      "--ref",
      "PR-20",
      "--role",
      "reviewer",
      ...WORKER,
      "--implementer",
      "claude-opus-5-5",
      "--available",
      KNOWN,
    ],
    exit: 5,
  },
  {
    name: "reviewer implicit role stage 2 (same family different model)",
    args: [
      "--ref",
      "PR-21",
      ...WORKER,
      "--implementer",
      "claude-opus-5-5",
      "--available",
      `${PAIR_CLAUDE},${PAIR_SONNET}`,
    ],
    exit: 5,
  },
  {
    name: "reviewer stage 3 (same model fresh context)",
    args: [
      "--ref",
      "PR-22",
      "--role",
      "reviewer",
      ...WORKER,
      "--implementer",
      "claude-opus-5-5",
      "--available",
      PAIR_CLAUDE,
    ],
    exit: 5,
  },
  {
    name: "orchestrator single provider ladder (no switch)",
    args: [
      "--ref",
      "PR-30",
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--available",
      PAIR_CLAUDE,
    ],
    exit: 5,
  },
  {
    name: "orchestrator two providers with phase-boundary switch",
    args: ["--ref", "PR-31", "--role", "orchestrator", "--coordination", "2", "--available", KNOWN],
    exit: 5,
  },
  {
    name: "bad --available entry with assets.yaml exits 1 with no writes",
    args: ["--ref", "PR-48", ...WORKER, "--available", "badentry"],
    exit: 1,
  },
  {
    name: "repeated exit 5 with same inputs writes no duplicate ledger row",
    args: [],
    steps: [
      { args: ["--ref", "PR-50", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
      { args: ["--ref", "PR-50", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
    ],
  },
  {
    name: "exit 5 -> pool-cap exit 0 -> exit 5 resolves and re-holds",
    args: [],
    steps: [
      { args: ["--ref", "PR-51", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
      {
        args: ["--ref", "PR-51", ...WORKER, "--available", PAIR_CLAUDE, "--pool-busy", "claude=2"],
        exit: 0,
      },
      { args: ["--ref", "PR-51", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
    ],
  },
  {
    name: "exit 5 with changed --available updates digest and appends row",
    args: [],
    steps: [
      { args: ["--ref", "PR-52", ...WORKER, "--available", PAIR_CLAUDE], exit: 5 },
      { args: ["--ref", "PR-52", ...WORKER, "--available", KNOWN], exit: 5 },
    ],
  },
  {
    name: "invalid existing .gates.json entries ignored with note",
    args: ["--ref", "PR-53", ...WORKER, "--available", PAIR_CLAUDE],
    home: { "ledger.jsonl.gates.json": '{"bad":{"not":"valid"}}\n' },
    exit: 5,
  },
  ...["{", "[]"].map((index) => ({
    name: `malformed gate index ${index} is repaired with Python parity`,
    args: ["--ref", "PR-53", ...WORKER, "--available", PAIR_CLAUDE],
    home: { "ledger.jsonl.gates.json": index },
    exit: 5,
  })),
  {
    name: "implementer with prior complete row in ledger matches Python",
    args: ["--ref", "PR-76", ...WORKER, "--available", KNOWN],
    rows: [
      {
        event: "complete",
        ts: "2026-12-24T10:00:00+00:00",
        repo: "work",
        ref: "PR-1",
        role: "implementer",
        provider: "claude",
        model: "claude-opus-5-5",
        effort: "medium",
        complexity: "standard",
        risk: "low",
        outcome: "ok",
      },
    ],
    exit: 5,
  },
  {
    name: "implementer with runtime engine ts in assets.yaml matches Python",
    args: ["--ref", "PR-77", ...WORKER, "--available", KNOWN],
    assets: `${ASSETS}preferences:\n  runtime:\n    engine: ts\n`,
    exit: 5,
  },
  {
    name: "user-hold with a tier records resume followup and owner-hold gate",
    args: ["--ref", "X", "--user-hold", "--needs", "T2"],
    compareFiles: true,
    exit: 0,
  },
  {
    name: "user-hold records resume followup and owner-hold gate",
    args: ["--ref", "PR-60", "--user-hold", "--needs", "provider:codex/T3"],
    exit: 0,
  },
  {
    name: "user-hold with --after records resume followup and owner-hold gate",
    args: [
      "--ref",
      "PR-61",
      "--user-hold",
      "--needs",
      "T2",
      "--after",
      "2026-12-26T00:00:00+00:00",
    ],
    exit: 0,
  },
  ...(
    [
      ["2027-01-05T24:00:00Z", [0, 1]],
      ["2027-01-05T12:30:00+00:60", [0]],
      ["\uFEFF2027-01-05", [1]],
      ["20270105", [0]],
      ["2027-01-05T1230Z", [0]],
      ["2027-01-05T12:30:00,5Z", [0]],
    ] as const
  ).map(([after, pythonExits]) => ({
    name: `user-hold defers --after ${JSON.stringify(after)}`,
    args: ["--ref", "PR-63", "--user-hold", "--needs", "T3", "--after", after],
    defers: true,
    pythonExits,
  })),
  ...["2027-02-29", "2027-04-31"].map((after) => ({
    name: `user-hold refuses --after ${after}`,
    args: ["--ref", "PR-69", "--user-hold", "--needs", "T3", "--after", after],
    compareFiles: true,
    exit: 1,
  })),
  ...[
    "0096-02-29",
    "2024-02-29",
    "2027-01-05T00:00:00+00:00",
    "2027-01-05T12",
    "2027-01-05T12:30Z",
    "2027-01-05T12:30:00",
  ].map((after) => ({
    name: `user-hold handles --after ${after}`,
    args: ["--ref", "PR-69", "--user-hold", "--needs", "T3", "--after", after],
    compareFiles: true,
    exit: 0,
  })),
  {
    name: "user-hold defers aliased provider in --needs",
    args: ["--ref", "PR-65", "--user-hold", "--needs", "provider:opus/T3"],
    assets:
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n    aliases:\n      claude-local: [opus]\n",
    defers: true,
  },
  // Must-defer forms (Slice B, Slice C, pool caps, unmodelled)
  {
    name: "--plan defers",
    args: ["--ref", "PR-62", "--plan", "p.md", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--ui defers",
    args: ["--ref", "PR-63", "--ui", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--prefer-family defers",
    args: ["--ref", "PR-64", "--prefer-family", "claude", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--below-tier defers",
    args: ["--ref", "PR-65", "--below-tier", "wait", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--catalog defers",
    args: ["--ref", "PR-66", "--catalog", "cat.yaml", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "--full defers",
    args: ["--ref", "PR-67", "--full", ...WORKER, "--available", KNOWN],
    defers: true,
  },
  {
    name: "assets max_concurrent instance cap defers",
    args: ["--ref", "PR-68", ...WORKER, "--available", KNOWN],
    assets:
      "version: 1\nproviders:\n  - id: claude\n    status: ok\n    max_concurrent: 2\n  - id: codex\n    status: ok\n",
    defers: true,
  },
  {
    name: "assets implementer_family preference defers",
    args: ["--ref", "PR-69", ...WORKER, "--available", KNOWN],
    assets: `${ASSETS}preferences:\n  implementer_family: claude\n`,
    defers: true,
  },
  {
    name: "assets with a due followup print Python's due line",
    args: ["--ref", "PR-70", ...WORKER, "--available", KNOWN],
    assets: FOLLOWUP_ASSETS,
    exit: 5,
  },
  {
    name: "reviewer with assets followups defers before writing",
    args: [
      "--ref",
      "PR-70",
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      ...WORKER,
      "--available",
      KNOWN,
    ],
    assets: FOLLOWUP_ASSETS,
    defers: true,
    pythonSays: "dispatch reviewer",
  },
  {
    name: "orchestrator with assets followups defers before writing",
    args: [
      "--ref",
      "PR-70",
      "--role",
      "orchestrator",
      "--coordination",
      "1",
      "--available",
      PAIR_CLAUDE,
    ],
    assets: FOLLOWUP_ASSETS,
    defers: true,
    pythonSays: "launch the orchestrator",
  },
  {
    name: "assets with float field defers",
    args: ["--ref", "PR-71", ...WORKER, "--available", KNOWN],
    assets: "version: 1\nproviders:\n  - id: claude\n    status: ok\n    used_percent: 42.5\n",
    defers: true,
  },
  {
    name: "no candidate meets tier defers",
    args: [
      "--ref",
      "PR-72",
      "--complexity",
      "frontier",
      "--risk",
      "high",
      "--available",
      "claude:claude-haiku-5-5",
    ],
    defers: true,
  },
  {
    name: "existing .gates.json with week-date retry_after defers",
    args: ["--ref", "PR-73", ...WORKER, "--available", PAIR_CLAUDE],
    home: {
      "ledger.jsonl.gates.json": JSON.stringify({
        "defer:work/PR-73": {
          gate: "defer",
          ref: "work/PR-73",
          reason: "usable-selection",
          inputs: null,
          grants: {},
          retry_after: "2026-W01-1T00:00:00+00:00",
          followups: [],
        },
      }),
    },
    defers: true,
  },
  {
    name: "TZ mismatch without --now defers",
    args: ["--ref", "PR-75", ...WORKER, "--available", KNOWN],
    env: { TZ: "Pacific/Auckland" },
    withNow: false,
    defers: true,
  },
  {
    name: "harness thread env with open plan defers for coordinator routing",
    args: ["--ref", "PR-74", "--role", "orchestrator", "--coordination", "1", "--available", KNOWN],
    home: { "plans/p.md": "# Plan\n" },
    env: { T3CODE_THREAD_ID: "thread-1" },
    defers: true,
  },
];

for (const spec of cases) {
  await test(spec.name, () => {
    const [pyBox, tsBox] = [makeSandbox(spec), makeSandbox(spec)];
    try {
      const steps: readonly {
        args: readonly string[];
        exit?: number | undefined;
      }[] = spec.steps ?? [{ args: spec.args, exit: spec.exit }];
      if (spec.defers === true) {
        const before = tree(tsBox.base);
        const first = steps[0];
        assert.ok(first !== undefined);
        const actual = runTs(
          tsBox,
          [...first.args, ...(spec.withNow === false ? [] : ["--now", NOW])],
          spec.env,
        );
        assert.equal(actual.kind, "defer", JSON.stringify(actual));
        assert.deepEqual(tree(tsBox.base), before, "deferred call must not write");
        if (spec.pythonSays !== undefined || spec.pythonExits !== undefined) {
          const pyBefore = tree(pyBox.base);
          const expected = runPy(pyBox, [...first.args, "--now", NOW], spec.env);
          if (spec.pythonSays !== undefined)
            assert.ok(expected.stdout.includes(spec.pythonSays), expected.stdout + expected.stderr);
          if (spec.pythonExits !== undefined) {
            assert.ok(
              expected.status !== null && spec.pythonExits.includes(expected.status),
              expected.stdout + expected.stderr,
            );
            if (expected.status === 1) {
              assert.ok(
                expected.stdout.startsWith("error: invalid --after timestamp"),
                expected.stdout,
              );
              assert.deepEqual(tree(pyBox.base), pyBefore, "Python refusal must not write");
            } else {
              assert.ok(expected.stdout.startsWith("followup recorded:"), expected.stdout);
            }
          }
        }
        return;
      }
      for (const step of steps) {
        const extra = spec.withNow === false ? [] : ["--now", NOW];
        const pyExtra = [
          ...extra,
          ...(spec.withAssetsFlag === true ? ["--assets", pyBox.assetsPath] : []),
          ...(spec.withLedgerFlag === true ? ["--ledger", pyBox.ledgerPath] : []),
        ];
        const tsExtra = [
          ...extra,
          ...(spec.withAssetsFlag === true ? ["--assets", tsBox.assetsPath] : []),
          ...(spec.withLedgerFlag === true ? ["--ledger", tsBox.ledgerPath] : []),
        ];
        const path = process.env.PATH ?? "";
        const ts = observe(tsBox.base, tsBox.work, path, [...step.args, ...tsExtra], () => {
          const actual = runTs(tsBox, [...step.args, ...tsExtra], spec.env);
          assert.equal(actual.kind, "handled", JSON.stringify(actual));
          return { code: actual.exitCode, stdout: actual.stdout, stderr: actual.stderr };
        });
        const py = observe(pyBox.base, pyBox.work, path, [...step.args, ...pyExtra], () => {
          const expected = runPy(pyBox, [...step.args, ...pyExtra], spec.env);
          return { code: expected.status, stdout: expected.stdout, stderr: expected.stderr };
        });
        if (step.exit !== undefined) assert.equal(ts.outcome.code, step.exit);
        assert.deepEqual(ts.outcome, py.outcome);
        if (spec.compareFiles === true)
          assert.deepEqual(comparable(ts, true), comparable(py, true));
        assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
        assert.deepEqual(readLedger(tsBox.ledgerPath), readLedger(pyBox.ledgerPath));
      }
    } finally {
      rmSync(pyBox.base, { recursive: true, force: true });
      rmSync(tsBox.base, { recursive: true, force: true });
    }
  });
}

await test("concurrent native and Python defer writers preserve every .gates.json entry", async () => {
  const box = makeSandbox({ assets: ASSETS });
  try {
    const pyChild = spawn(
      "python3",
      [orch, "defer", "--ref", "PR-101", ...WORKER, "--available", PAIR_CLAUDE, "--now", NOW],
      {
        cwd: box.work,
        env: {
          PATH: process.env.PATH,
          HOME: box.home,
          XDG_STATE_HOME: box.xdg,
          AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
          AO_HOST_ID: "test-host",
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const args = ["--ref", "PR-102", ...WORKER, "--available", PAIR_CODEX, "--now", NOW];
    const first = runTs(box, args);
    assert.equal(await new Promise<number | null>((r) => pyChild.once("close", r)), 5);
    if (first.kind === "defer") assert.equal(first.reason, "the host changed meanwhile");
    const tsResult = first.kind === "defer" ? runTs(box, args) : first;
    assert.equal(tsResult.kind, "handled", JSON.stringify(tsResult));
    assert.equal(tsResult.exitCode, 5);
    const gates = readGates(box.ledgerPath);
    assert.ok(gates !== null);
    assert.ok(Object.hasOwn(gates, "defer:work/PR-102"));
    assert.ok(Object.hasOwn(gates, "defer:work/PR-101"));
    assert.equal(readLedger(box.ledgerPath).length, 2);
  } finally {
    rmSync(box.base, { recursive: true, force: true });
  }
});

await test("git checkout with origin remote derives repo name matching Python", () => {
  const [pyBox, tsBox] = [makeSandbox({ assets: ASSETS }), makeSandbox({ assets: ASSETS })];
  try {
    for (const box of [pyBox, tsBox]) {
      spawnSync("git", ["init", "-q"], { cwd: box.work });
      spawnSync("git", ["remote", "add", "origin", "https://example.com/org/sample-repo.git"], {
        cwd: box.work,
      });
    }
    const args = ["--ref", "PR-200", ...WORKER, "--available", PAIR_CLAUDE, "--now", NOW];
    const [actual, expected] = [runTs(tsBox, args), runPy(pyBox, args)];
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.deepEqual(readGates(tsBox.ledgerPath), readGates(pyBox.ledgerPath));
    assert.deepEqual(readLedger(tsBox.ledgerPath), readLedger(pyBox.ledgerPath));
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

await test("missing ledger parent directory is created on handled verdict", () => {
  const [pyBox, tsBox] = [makeSandbox({ assets: ASSETS }), makeSandbox({ assets: ASSETS })];
  try {
    const [pyLedger, tsLedger] = [
      join(pyBox.base, "nested/dir/ledger.jsonl"),
      join(tsBox.base, "nested/dir/ledger.jsonl"),
    ];
    const args = ["--ref", "PR-NESTED", ...WORKER, "--available", PAIR_CLAUDE, "--now", NOW];
    const [actual, expected] = [
      runTs(tsBox, [...args, "--ledger", tsLedger]),
      runPy(pyBox, [...args, "--ledger", pyLedger]),
    ];
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.deepEqual(readGates(tsLedger), readGates(pyLedger));
    assert.deepEqual(readLedger(tsLedger), readLedger(pyLedger));
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

await test("R1: defer --plan with broken dispatch.json defers with zero writes", () => {
  const box = makeSandbox({ assets: ASSETS });
  try {
    const plansDir = join(dirname(box.assetsPath), "plans");
    mkdirSync(plansDir, { recursive: true });
    const planPath = join(plansDir, "harvest.md");
    writeFileSync(
      planPath,
      [
        "# Harvest",
        "",
        "## Current state",
        "",
        "- Owner thread: t-1",
        "",
        "### Items",
        "",
        "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
        "| -- | ---- | ----- | ---------- | ----------- | ------- | ---- | ----- | ------- |",
        "| item-7 | Prune | pending | #7 | no | | | | |",
        "| item-10 | Sharpen | pending | #10 | no | | | | |",
        "",
      ].join("\n"),
    );
    writeFileSync(`${planPath}.dispatch.json`, "{broken");
    const actual = runTs(box, [
      "--plan",
      "harvest",
      "--ref",
      "item-7",
      ...WORKER,
      "--available",
      KNOWN,
      "--now",
      NOW,
    ]);
    assert.equal(actual.kind, "defer", JSON.stringify(actual));
    assert.equal(existsSync(box.ledgerPath), false, "ledger must not be written before defer");
    assert.equal(
      existsSync(`${box.ledgerPath}.gates.json`),
      false,
      "gate index must not be written before defer",
    );
  } finally {
    rmSync(box.base, { recursive: true, force: true });
  }
});

await test("R3: defer --plan exit 5 omits independent items and matches Python", () => {
  const [pyBox, tsBox] = [makeSandbox({ assets: ASSETS }), makeSandbox({ assets: ASSETS })];
  const body = [
    "# Harvest",
    "",
    "## Current state",
    "",
    "- Owner thread: t-1",
    "",
    "### Items",
    "",
    "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
    "| -- | ---- | ----- | ---------- | ----------- | ------- | ---- | ----- | ------- |",
    "| item-7 | Prune | pending | #7 | no | | | | |",
    "| item-10 | Sharpen | pending | #10 | no | | | | |",
    "",
  ].join("\n");
  try {
    for (const box of [pyBox, tsBox]) {
      const plansDir = join(dirname(box.assetsPath), "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(join(plansDir, "harvest.md"), body);
    }
    const args = [
      "--plan",
      "harvest",
      "--ref",
      "item-7",
      ...WORKER,
      "--available",
      KNOWN,
      "--now",
      NOW,
    ];
    const [actual, expected] = [runTs(tsBox, args), runPy(pyBox, args)];
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 5);
    assert.equal(expected.status, 5);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stdout.includes("independent:"), false);
    assert.equal(actual.stdout.includes("evaluate the listed independent items"), false);
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

for (const [label, ref, rows] of [
  ["missing --ref", "item-missing", "| item-7 | Prune | pending | #7 | no | | | | |"],
  [
    "duplicate --ref",
    "item-7",
    "| item-7 | Prune | pending | #7 | no | | | | |\n| item-7 | Again | pending | #8 | no | | | | |",
  ],
] as const) {
  await test(`F3: defer --plan matches Python diagnostic for ${label}`, () => {
    const [pyBox, tsBox] = [makeSandbox({ assets: ASSETS }), makeSandbox({ assets: ASSETS })];
    const body = [
      "# Harvest",
      "",
      "## Current state",
      "",
      "- Owner thread: t-1",
      "",
      "### Items",
      "",
      "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
      "| -- | ---- | ----- | ---------- | ----------- | ------- | ---- | ----- | ------- |",
      rows,
      "",
    ].join("\n");
    try {
      for (const box of [pyBox, tsBox]) {
        const plansDir = join(dirname(box.assetsPath), "plans");
        mkdirSync(plansDir, { recursive: true });
        writeFileSync(join(plansDir, "harvest.md"), body);
      }
      const args = [
        "--plan",
        "harvest",
        "--ref",
        ref,
        ...WORKER,
        "--available",
        KNOWN,
        "--now",
        NOW,
      ];
      const [actual, expected] = [runTs(tsBox, args), runPy(pyBox, args)];
      assert.equal(actual.kind, "handled", JSON.stringify(actual));
      assert.equal(expected.status, 1);
      assert.equal(actual.exitCode, expected.status);
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
    } finally {
      rmSync(pyBox.base, { recursive: true, force: true });
      rmSync(tsBox.base, { recursive: true, force: true });
    }
  });
}

await test("R2: defer --plan with missing ID and omitted selection flags reports the plan, not the flags", () => {
  const box = makeSandbox({ assets: ASSETS });
  try {
    const plansDir = join(dirname(box.assetsPath), "plans");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(
      join(plansDir, "harvest.md"),
      [
        "# Harvest",
        "",
        "## Current state",
        "",
        "- Owner thread: t-1",
        "",
        "### Items",
        "",
        "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
        "| -- | ---- | ----- | ---------- | ----------- | ------- | ---- | ----- | ------- |",
        "| item-7 | Prune | pending | #7 | no | | | | |",
        "",
      ].join("\n"),
    );
    const args = ["--plan", "harvest", "--ref", "item-missing", "--now", NOW];
    const actual = runTs(box, args);
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    const expected = runPy(box, args);
    assert.equal(expected.status, 1);
    assert.equal(expected.stdout.includes("no item item-missing"), true, expected.stdout);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(existsSync(box.ledgerPath), false);
  } finally {
    rmSync(box.base, { recursive: true, force: true });
  }
});

await test("R3: defer --plan with duplicate title containing spaces returns use a unique item ID", () => {
  const [pyBox, tsBox] = [makeSandbox({ assets: ASSETS }), makeSandbox({ assets: ASSETS })];
  const body = [
    "# Harvest",
    "",
    "## Current state",
    "",
    "- Owner thread: t-1",
    "",
    "### Items",
    "",
    "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
    "| -- | ---- | ----- | ---------- | ----------- | ------- | ---- | ----- | ------- |",
    "| item-7 | Sharpen tools | pending | #7 | no | | | | |",
    "| item-8 | Sharpen tools | pending | #8 | no | | | | |",
    "",
  ].join("\n");
  try {
    for (const box of [pyBox, tsBox]) {
      const plansDir = join(dirname(box.assetsPath), "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(join(plansDir, "harvest.md"), body);
    }
    const args = [
      "--plan",
      "harvest",
      "--ref",
      "Sharpen tools",
      ...WORKER,
      "--available",
      KNOWN,
      "--now",
      NOW,
    ];
    const [actual, expected] = [runTs(tsBox, args), runPy(pyBox, args)];
    assert.equal(actual.kind, "handled", JSON.stringify(actual));
    assert.equal(expected.status, 1);
    assert.equal(actual.exitCode, expected.status);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.stdout, "action: use a unique item ID\n");
  } finally {
    rmSync(pyBox.base, { recursive: true, force: true });
    rmSync(tsBox.base, { recursive: true, force: true });
  }
});

for (const [label, extra] of [
  ["--pool-cap 0", [...WORKER, "--available", KNOWN, "--pool-cap", "0"]],
  ["--available invalid-offer", [...WORKER, "--available", "invalid-offer"]],
] as const) {
  await test(`R2: defer --plan with missing ID and ${label} reports the plan with zero writes`, () => {
    const box = makeSandbox({ assets: ASSETS });
    try {
      const plansDir = join(dirname(box.assetsPath), "plans");
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(
        join(plansDir, "harvest.md"),
        [
          "# Harvest",
          "",
          "## Current state",
          "",
          "- Owner thread: t-1",
          "",
          "### Items",
          "",
          "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
          "| -- | ---- | ----- | ---------- | ----------- | ------- | ---- | ----- | ------- |",
          "| item-7 | Prune | pending | #7 | no | | | | |",
          "",
        ].join("\n"),
      );
      const args = ["--plan", "harvest", "--ref", "item-missing", ...extra, "--now", NOW];
      const actual = runTs(box, args);
      assert.equal(actual.kind, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, runPy(box, args).stdout);
      assert.equal(existsSync(box.ledgerPath), false);
      assert.equal(existsSync(`${box.ledgerPath}.gates.json`), false);
    } finally {
      rmSync(box.base, { recursive: true, force: true });
    }
  });
}

await test("F1: defer --plan defers legacy Items table without ID column with zero writes", () => {
  const box = makeSandbox({ assets: ASSETS });
  try {
    const plansDir = join(dirname(box.assetsPath), "plans");
    mkdirSync(plansDir, { recursive: true });
    const legacy = [
      "# Legacy plan",
      "",
      "## Current state",
      "",
      "- Owner thread: t-1",
      "",
      "### Items",
      "",
      "| Item | What | State | Needs owner |",
      "| ---- | ---- | ----- | ----------- |",
      "| work | Do work | pending | yes: proceed? |",
      "| other | Do other | pending | no |",
      "",
    ].join("\n");
    writeFileSync(join(plansDir, "legacy.md"), legacy);
    const args = [
      "--plan",
      "legacy",
      "--ref",
      "work",
      ...WORKER,
      "--available",
      PAIR_CODEX,
      "--pool-busy",
      "codex=2",
      "--now",
      NOW,
    ];
    const actual = runTs(box, args);
    assert.equal(actual.kind, "defer", JSON.stringify(actual));
    assert.equal(existsSync(box.ledgerPath), false);
    assert.equal(existsSync(`${box.ledgerPath}.gates.json`), false);
    const expected = runPy(box, args);
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(expected.stdout.includes("independent: other"), true, expected.stdout);
  } finally {
    rmSync(box.base, { recursive: true, force: true });
  }
});
