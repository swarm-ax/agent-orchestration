import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  answers,
  three,
  work,
  type Call,
  type Host,
  type Kit,
} from "./alias-evidence-fixture.test.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, git, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const both = ["github", "forge"] as const;
const actionOf = (stdout: string) =>
  stdout.split("\n").find((line) => line.startsWith("action: ")) ?? "";

const padded = (k: Kit) => ({
  base: ` ${k.base.toUpperCase()} `,
  head: ` ${k.head.toUpperCase()} `,
});
const twoPadded = (k: Kit) => {
  const [first = {}, second = {}] = k.plan("work2");
  return [...k.plan(), first, { ...second, ...padded(k) }];
};

type ExactCase = [title: string, call: Omit<Call, "host">, hosts: readonly Host[], marker: string];
const exactCases: ExactCase[] = [
  ["E16 plan-retry", { source: "live", rows: (k) => k.plan() }, both, "--plan-ref work"],
  [
    "E32 padded two plans retry",
    { source: "live", rows: (k) => [...twoPadded(k), k.row({ repo: "example" })] },
    both,
    '"$REVIEW_BASE"',
  ],
  [
    "E33 uppercase one plan retry",
    {
      source: "live",
      rows: (k) => {
        const [first = {}, second = {}] = k.plan();
        return [first, { ...second, ...padded(k) }];
      },
    },
    both,
    "--plan-ref work",
  ],
  [
    "E34 absent two plans retry",
    { source: "absent", ref: () => "#7", rows: twoPadded },
    ["github"],
    '"$REVIEW_BASE"',
  ],
  [
    "E41 matching remote bare impl plan-cap",
    { source: "absent", rows: (k) => [k.row({ ...work, ref_identity: undefined }), ...k.plan()] },
    ["github"],
    "review-round --cap",
  ],
  [
    "E43 foreign namespace plan-retry",
    {
      source: "live",
      rows: (k) =>
        k.plan().map((row) => ({
          ...row,
          ref_identity: { version: 1, kind: "local", namespace: "elsewhere", local_id: "work" },
        })),
    },
    both,
    "--plan-ref work",
  ],
  [
    "saved github overlapping plan-cap",
    { source: "saved", rows: (k) => k.plan() },
    ["github"],
    "review-round --cap",
  ],
  [
    "saved forge overlapping cr-url",
    { source: "saved", rows: (k) => k.plan() },
    ["forge"],
    '--ref "$CHANGE_REQUEST_URL"',
  ],
  [
    "F3 forge-live issue-route impl does not exclude plan",
    {
      source: "live",
      rows: (k) => [
        k.row({
          ...work,
          ref_identity: {
            version: 1,
            authority: "forge.example",
            repo_path: "team/example",
            kind: "issue",
            item_id: "7",
            proof: { fetch: "forge.example/team/example", route: "issues" },
          },
        }),
        ...k.plan(),
      ],
    },
    ["forge"],
    "--plan-ref work",
  ],
];

for (const [title, call, hosts, marker] of exactCases)
  for (const host of hosts)
    void test(`1c exact parity ${title}: ${host}`, (t) => {
      const { python, native } = answers(t, { ...call, host });
      assert.equal(python.wrote, false);
      assert.equal(native.wrote, false);
      assert.equal(native.reply.status, "handled", JSON.stringify(native.reply));
      assert.equal(native.reply.exitCode, python.reply.exitCode);
      assert.equal(actionOf(native.reply.stdout), actionOf(python.reply.stdout));
      assert.ok(actionOf(native.reply.stdout).includes(marker), native.reply.stdout);
    });

const unnamed =
  (ref: string, count = 3) =>
  (k: Kit) =>
    three((run_id) =>
      k.row({ ref, ref_identity: undefined, repo: undefined, result: "clean", run_id }),
    ).slice(0, count);

const f5Cases: [title: string, call: Omit<Call, "host">][] = [
  ["E35 F5/E1 #7", { source: "absent", ref: () => "#7", rows: unnamed("#7") }],
  ["E35 F5/E3 PR-7", { source: "absent", ref: () => "PR-7", rows: unnamed("PR-7") }],
  [
    "E35 F5/E4 max_rounds 1",
    { source: "absent", ref: () => "#7", assets: "    max_rounds: 1\n", rows: unnamed("#7", 1) },
  ],
  [
    "E35 F5/findings",
    {
      source: "absent",
      ref: () => "#7",
      rows: (k) => [k.row({ ref: "#7", ref_identity: undefined, repo: undefined })],
    },
  ],
  ["E35 F5/two unnamed", { source: "absent", ref: () => "#7", rows: unnamed("#7", 2) }],
  [
    "E36 F5/E2 #7 --plan",
    { source: "absent", ref: () => "#7", more: ["--plan"], rows: unnamed("#7") },
  ],
];

for (const [title, call] of f5Cases)
  void test(`1c F5 safeguard ${title}`, (t) => {
    const { python, native } = answers(t, { ...call, host: "github" });
    assert.ok(python.reply.stdout.includes("whether to map"), python.reply.stdout);
    assert.equal(native.wrote, false);
    assert.equal(native.reply.status, "defer", JSON.stringify(native.reply));
    assert.equal(native.calls, "");
  });

void test("1c E37 F5/claim with slash holds without writing", (t) => {
  const { python, native } = answers(t, {
    host: "github",
    source: "absent",
    ref: () => "org/demo#7",
    rows: unnamed("org/demo#7"),
  });
  assert.equal(python.wrote, false);
  assert.equal(native.wrote, false);
  assert.equal(native.reply.status, "handled", JSON.stringify(native.reply));
  assert.equal(native.reply.exitCode, 3);
  assert.ok(
    native.reply.stdout.includes("cannot prove which project owns this ref"),
    native.reply.stdout,
  );
});

for (const [title, extra] of [
  ["E39 F6/F1b non-matching remote bare impl", []],
  ["E40 F6/F1c --plan non-matching remote bare impl", ["--plan"]],
] as const)
  void test(`1c ${title}`, (t) => {
    const fx = makeRepoFixture("## Orchestration\n- Repo-name: example\n- Land: squash merge\n");
    t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
    git(fx.repo, ["remote", "set-url", "origin", "git@github.com:other/repo.git"]);
    const target = "github.com/org/demo#7";
    const stateDir = join(fx.dir, "state");
    const ledger = join(stateDir, "ledger.jsonl");
    const gates = join(stateDir, "gates.json");
    const rows = [
      { ...cleanRow(target, fx.base, fx.head, "i"), repo: "candidate", ...work },
      {
        ...cleanRow("work", fx.base, fx.head, "w1"),
        repo: "candidate",
        ...work,
        ref_identity: { version: 1, kind: "local", namespace: "candidate", local_id: "work" },
      },
      {
        ...cleanRow("work", fx.base, fx.head, "w2"),
        repo: "candidate",
        result: "clean",
        ref_identity: { version: 1, kind: "local", namespace: "candidate", local_id: "work" },
      },
    ];
    const data = rows.map((row) => JSON.stringify(row) + "\n").join("");
    const args = [
      "--repo",
      fx.repo,
      "--ref",
      target,
      "--risk",
      "low",
      "--repo-name",
      "candidate",
      "--ledger",
      ledger,
      "--assets",
      fx.assets,
      ...extra,
    ];
    const reset = () => {
      rmSync(stateDir, { recursive: true, force: true });
      mkdirSync(stateDir);
      writeFileSync(ledger, data);
    };
    reset();
    const python = runPy(args, fx.repo, fx.env);
    assert.ok(python.stdout.includes("whether to map"), python.stdout);
    reset();
    const native = landCheckCmd(args, { cwd: fx.repo, env: fx.env });
    assert.equal(existsSync(gates), false);
    assert.equal(readFileSync(ledger, "utf8"), data);
    assert.equal(native.status, "defer", JSON.stringify(native));
  });

const missing = "1".repeat(40);
const len64 = "x".repeat(64);
const len65 = "x".repeat(65);
const r1r2Exact: [title: string, rows: Call["rows"]][] = [
  [
    "R1 valid then stale missing-commit plan",
    (k) => [...k.plan(), ...k.plan("stale", { head: missing })],
  ],
  [
    "R1 stale missing-commit then valid plan",
    (k) => [...k.plan("stale", { head: missing }), ...k.plan()],
  ],
  ["R2 64-char explicit local identity", (k) => k.plan(len64)],
];

for (const [title, rows] of r1r2Exact)
  for (const source of ["live", "saved"] as const)
    void test(`1c ${title}: ${source}`, (t) => {
      const { python, native } = answers(t, { host: "github", source, rows });
      assert.equal(python.wrote, false);
      assert.equal(native.wrote, false);
      assert.equal(native.reply.status, "handled", JSON.stringify(native.reply));
      assert.equal(native.reply.exitCode, python.reply.exitCode);
      assert.equal(actionOf(native.reply.stdout), actionOf(python.reply.stdout));
      assert.ok(
        actionOf(native.reply.stdout).includes(
          source === "live" ? "--plan-ref" : "review-round --cap",
        ),
        native.reply.stdout,
      );
    });

const r1r2Controls: [title: string, rows: Call["rows"]][] = [
  ["R1 stale missing-commit plan only", (k) => k.plan("stale", { head: missing })],
  [
    "R2 64-char ref without ref_identity",
    (k) => k.plan(len64).map((row) => ({ ...row, ref_identity: undefined })),
  ],
  [
    "R2 64-char ref with empty namespace",
    (k) =>
      k.plan(len64).map((row) => ({
        ...row,
        ref_identity: { version: 1, kind: "local", namespace: "", local_id: len64 },
      })),
  ],
  [
    "R2 64-char ref with invalid ref_identity version",
    (k) =>
      k.plan(len64).map((row) => ({
        ...row,
        ref_identity: { version: 2, kind: "local", namespace: "candidate", local_id: len64 },
      })),
  ],
  ["R2 65-char ref", (k) => k.plan(len65)],
];

for (const [title, rows] of r1r2Controls)
  for (const source of ["live", "saved"] as const)
    void test(`1c control ${title}: ${source}`, (t) => {
      const { python, native } = answers(t, { host: "github", source, rows });
      assert.equal(native.reply.status, "handled", JSON.stringify(native.reply));
      assert.equal(native.reply.exitCode, python.reply.exitCode);
      assert.equal(actionOf(native.reply.stdout), actionOf(python.reply.stdout));
      assert.equal(native.wrote, python.wrote);
    });

for (const [label, kind] of [
  ["plan", "plan"],
  ["ownPlan", "ownPlan"],
  ["planFinding", "planFinding"],
] as const)
  for (const host of both)
    void test(`1c F1 --base only absent ${label}: ${host}`, (t) => {
      const fx = makeRepoFixture("## Orchestration\n- Repo-name: example\n- Land: squash merge\n");
      t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
      const [authority, path] =
        host === "github" ? ["github.com", "org/demo"] : ["forge.example", "team/example"];
      const project = `${authority}/${path}`;
      const target = `${project}#7`;
      git(fx.repo, [
        "remote",
        "set-url",
        "origin",
        host === "github" ? `https://${project}.git` : `git@forge.example:team/example`,
      ]);
      const stateDir = join(fx.dir, "state");
      const ledger = join(stateDir, "ledger.jsonl");
      const gates = join(stateDir, "gates.json");
      const planRepo = kind === "ownPlan" ? "example" : "candidate";
      const ref_identity = { version: 1, kind: "local", namespace: planRepo, local_id: "work" };
      const rows = [
        { ...cleanRow("work", fx.base, fx.head, "w1"), repo: planRepo, ...work, ref_identity },
        {
          ...cleanRow("work", fx.base, fx.head, "w2"),
          repo: planRepo,
          result: "clean",
          ref_identity,
        },
        ...(kind === "planFinding"
          ? [{ ...cleanRow("PR-7", fx.base, fx.head, "f"), repo: "candidate", result: "findings" }]
          : []),
      ];
      const data = rows.map((row) => JSON.stringify(row) + "\n").join("");
      const args = [
        "--repo",
        fx.repo,
        "--ref",
        target,
        "--risk",
        "low",
        "--base",
        fx.base,
        "--repo-name",
        "candidate",
        "--ledger",
        ledger,
        "--assets",
        fx.assets,
      ];
      const reset = () => {
        rmSync(stateDir, { recursive: true, force: true });
        mkdirSync(stateDir);
        writeFileSync(ledger, data);
      };
      reset();
      const python = runPy(args, fx.repo, fx.env);
      assert.equal(existsSync(gates), false);
      assert.equal(readFileSync(ledger, "utf8"), data);
      reset();
      const native = landCheckCmd(args, { cwd: fx.repo, env: fx.env });
      assert.equal(existsSync(gates), false);
      assert.equal(readFileSync(ledger, "utf8"), data);
      assert.equal(native.status, "handled", JSON.stringify(native));
      assert.equal(native.exitCode, python.exitCode);
      assert.equal(actionOf(native.stdout), actionOf(python.stdout));
      assert.ok(actionOf(native.stdout).includes("review-round --cap"), native.stdout);
    });
