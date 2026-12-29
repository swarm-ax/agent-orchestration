// `log` for managed phase refs, `--requested`/`--effective`, `--surface-rule`, policy friction
// defaults without `--repo-dir`: each handled case against the real orch.py (exit code, stdout,
// stderr and tree), and the key outputs and layer 1 defers asserted without Python.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { alreadyLogged } from "./attempt.ts";
import { close, FILL, ledger, NO_CORE, NOW, pick, ref, row, rub } from "./builders.process.test.ts";
import { writeOnce } from "./common.ts";
import {
  c,
  checkout,
  d,
  fin,
  git,
  ledgerText,
  build,
  play,
  reset,
  runCases,
  rx,
  sel,
  tree,
  type Case,
  type Run,
} from "./harness.process.test.ts";

const PHASE = "orch-0123456789abcdef01234567";
const phase = (over = {}, ...extra: string[]): Run =>
  sel({ role: "orchestrator", ...over }, ...ref(PHASE), ...extra);
const phaseDone = (over = {}, ...extra: string[]): Run =>
  fin({ ...NO_CORE, role: "orchestrator", ...over }, ...ref(PHASE), ...extra);
const OPUS = "claude:claude-opus-5-5@high";
const SONNET = "claude:claude-sonnet-5-5@high";
const requested = (value: string): string[] => ["--requested", value];
const effective = (value: string): string[] => ["--effective", value];
const ALIASED = "xx:example-model@high";
const NON_ASCII: Partial<Case> = {
  home: {
    "catalog.local.yaml": "models:\n  - id: mod\u00e8le\n    aliases: [example-model]\n",
  },
};
const rule = (name: string, over = {}, ...extra: string[]): Run =>
  sel(over, "--surface-rule", name, ...extra);

const line = (fields: Record<string, unknown>): string =>
  JSON.stringify({ ts: "2025-12-31T00:00:00+00:00", repo: "r", ...fields }) + "\n";
const note = line({ event: "friction", ref: "a", severity: "P2" });
const start = line({ event: "retro", phase: "start", claim: "one" });
const claimed = (...extra: string[]): Run => [
  "log",
  "--event",
  "retro",
  "--repo",
  "r",
  "--claim",
  "one",
  "--now",
  NOW,
  ...extra,
];
const POLICY = '## Orchestration\n\n- Ledger: {"friction_default_severity":"P1"}\n';
const policy = (body = POLICY): Partial<Case> => ({
  work: { "AGENTS.md": body },
  setup: checkout,
});
const bare = rub({ severity: null, category: null });

const cases: Case[] = [
  c("a managed phase select is a conversation", [phase()], {
    has: rx`"surface":"conversation".*"ref":"orch-0123456789abcdef01234567"`,
  }),
  c("a managed phase select replayed appends once", [phase(), phase()]),
  c("a managed phase replay in the ledger's archive", [phase()], {
    home: {
      "ledger.jsonl.archive-0000000000000001": line({
        event: "select",
        ref: PHASE,
        role: "orchestrator",
      }),
    },
  }),
  c("a managed phase select of another role still appends", [phase()], {
    ...ledger(line({ event: "select", ref: PHASE, role: "reviewer" })),
  }),
  c("a managed phase keeps an explicit surface", [phase({}, "--surface", "subagent")]),
  c("a managed phase completed and replayed", [phase(), phaseDone(), phaseDone()], {
    has: rx`"event":"complete".*"surface":"conversation"`,
  }),
  c("a failed managed phase with its signal replayed", [
    phase(),
    phaseDone({ outcome: "failed" }, "--failure-stage", "dispatch"),
    phaseDone({ outcome: "failed" }, "--failure-stage", "dispatch"),
  ]),
  c("a managed phase ref for an implementer is an ordinary ref", [
    pick({ role: "reviewer" }, "--surface", "subagent"),
    sel({}, ...ref(PHASE)),
    sel({}, ...ref(PHASE)),
  ]),

  d("a managed phase over a truncated row, before any lock exists", [phase()], {
    ...ledger('{"event":"select", "ref":'),
  }),
  d("a replayed managed phase on a host without an id", [phase()], {
    ...ledger(line({ event: "select", ref: PHASE, role: "orchestrator" })),
    state: false,
  }),
  d("a requested rung whose catalog id is not ASCII", [pick({}, ...requested(ALIASED))], NON_ASCII),
  d(
    "an effective rung whose catalog id is not ASCII",
    [pick({}, ...effective(ALIASED))],
    NON_ASCII,
  ),
  c("a select records the requested rung", [pick({}, ...requested(OPUS))], {
    has: rx`"requested":"claude:claude-opus-5-5@high","service_tier"`,
  }),
  c(
    "a select records both rungs and flags a mismatch",
    [pick({}, ...requested(OPUS), ...effective(SONNET))],
    { has: rx`"mismatch":true` },
  ),
  c(
    "a complete with a differing effective rung warns",
    [pick(), close({}, ...requested(OPUS), ...effective(SONNET))],
    { has: rx`"requested":[^,]+,"effective":[^,]+,"service_tier".*"mismatch":true` },
  ),
  c("matching rungs warn nothing", [pick(), close({}, ...requested(OPUS), ...effective(OPUS))]),
  c("an unknown effective effort of the same model is no mismatch", [
    fin(
      { ...NO_CORE, role: "orchestrator" },
      ...ref("item-9"),
      ...requested(OPUS),
      ...effective("claude:claude-opus-5-5@unknown"),
    ),
  ]),
  c(
    "an unknown effective effort of another model is a mismatch",
    [
      fin(
        { ...FILL, role: "orchestrator" },
        ...requested(OPUS),
        ...effective("claude:claude-sonnet-5-5@unknown"),
      ),
    ],
    { has: rx`"mismatch":true` },
  ),
  c(
    "an unknown effort is refused outside an orchestrator",
    [close({}, ...effective("claude:claude-opus-5-5@unknown"))],
    ledger(row({})),
  ),
  c("an invalid requested rung is refused", [pick({}, ...requested("nope"))]),
  c("an invalid effective rung is refused", [pick({}, ...effective("a:b@c"))]),
  c("requested is judged before effective and the run id", [
    pick({}, ...requested("x"), ...effective("y"), "--run-id", "a b"),
  ]),
  c(
    "an orchestrator complete inherits its select's effective rung",
    [phase({}, ...effective(OPUS)), phaseDone()],
    { has: rx`"event":"complete".*"effective":"claude:claude-opus-5-5@high"` },
  ),
  c(
    "an inherited effective rung can mismatch the requested one",
    [phase({}, ...effective(OPUS)), phaseDone({}, ...requested(SONNET))],
    { has: rx`"mismatch":true` },
  ),
  d("an inherited effective rung that is not text", [phaseDone()], {
    ...ledger(line({ event: "select", ref: PHASE, role: "orchestrator", effective: 5 })),
  }),

  c("a conversation surface rule", [rule("phases")], {
    has: rx`"surface":"conversation".*"surface_rule":"phases"`,
  }),
  c("a subagent surface rule", [rule("bounded-work", {}, "--provisional")], {
    has: rx`"surface":"subagent".*"surface_rule":"bounded-work","provisional":true`,
  }),
  c("a surface rule agreeing with --surface", [rule("harness", {}, "--surface", "subagent")]),
  c("a surface rule contradicting --surface", [rule("hours", {}, "--surface", "subagent")]),
  c("a surface rule on a complete", [fin({}, "--surface-rule", "phases")]),
  c("a surface rule then its complete", [rule("children", {}, ...ref()), close()]),

  c(
    "policy friction defaults without --repo-dir",
    [rub({ repo: null, severity: null, category: null })],
    {
      ...policy(),
      setup: (box) => {
        checkout(box);
        git(box, "remote", "add", "origin", "https://github.com/team/widget.git");
      },
      has: rx`"severity":"P1"`,
    },
  ),
  c(
    "policy friction defaults apply to the checkout's repository only",
    [rub({ repo: "other", severity: null, category: null })],
    policy('## Orchestration\n\n- Repo-name: r\n- Ledger: {"friction_default_severity":"P1"}\n'),
  ),
  c("policy friction defaults with a Repo-name", [bare], {
    ...policy('## Orchestration\n\n- Repo-name: r\n- Ledger: {"friction_default_severity":"P1"}\n'),
    has: rx`"severity":"P1"`,
  }),
  c("friction without a Ledger policy never derives the checkout's repository", [bare], {
    setup: (box) => {
      checkout(box);
      git(box, "remote", "add", "origin", "https://example.com/team/huerto-\u00f1.git");
    },
    has: rx`"event":"friction"`,
  }),

  d(
    "a managed orchestrator complete over a non-ASCII model, before any lock exists",
    [phaseDone()],
    ledger(line({ event: "select", ref: PHASE, role: "orchestrator", model: "mod\u00e8le" })),
  ),
  d(
    "--defer-rows stays with Python, whatever the writers' lock holds",
    [claimed("--defer-rows", "1")],
    { home: { "ledger.jsonl": note + start, "ledger.jsonl.write.lock.sqlite": "no database" } },
  ),
  d("a surface rule refusal beside a tier only Python checks", [
    rule("phases", {}, "--surface", "subagent", "--service-tier", "bogus"),
  ]),
  d(
    "an unreadable --requested beside a local catalog without a model id",
    [pick({}, ...requested("x"))],
    { home: { "catalog.local.yaml": "models:\n  - family: missing-id\n" } },
  ),
];

await runCases(cases);

const run = (spec: Case): { stdout: string[]; ledger: string } => {
  const base = mkdtempSync(join(tmpdir(), "ledger-o16a-"));
  try {
    const { results, files } = play(spec, join(base, "box"), true);
    return { stdout: results.map((result) => result.stdout), ledger: ledgerText(files) };
  } finally {
    reset(join(base, "box"));
    rmSync(base, { recursive: true, force: true });
  }
};

await test("a replayed managed phase writes one row and says so", () => {
  const { stdout, ledger: rows } = run(c("phase", [phase(), phase()]));
  assert.equal(stdout[1], `ok: select already logged for ${PHASE} (orchestrator)\n`);
  assert.equal(rows.split("\n").filter((each) => each !== "").length, 1);
});

await test("a differing effective rung is flagged and reported", () => {
  const { stdout, ledger: rows } = run(
    c("mismatch", [pick({}, ...requested(OPUS), ...effective(SONNET))]),
  );
  assert.match(
    stdout[0] ?? "",
    rx`^warning: effective claude:claude-sonnet-5-5@high differs from requested claude:claude-opus-5-5@high; check the thread settings`,
  );
  assert.match(rows, rx`"mismatch":true`);
});

await test("a contradicted surface rule refuses without writing", () => {
  const { stdout, ledger: rows } = run(c("rule", [rule("hours", {}, "--surface", "subagent")]));
  assert.equal(
    stdout[0],
    "action: use --surface-rule with a matching --surface on log --event select\n",
  );
  assert.equal(rows, "");
});

const UNSAFE = "Python names an unsafe lock sidecar";
/** A dangling symlink as a lock sidecar: the port must defer for that reason and touch nothing. */
const unsafeSidecar = async (lock: string, argv: Run, home?: Record<string, string>) =>
  test(`an unsafe ${lock} sidecar defers ${argv.slice(0, 3).join(" ")} untouched`, () => {
    const spec = d(lock, [argv], {
      ...(home === undefined ? {} : { home }),
      setup: (box) => {
        checkout(box);
        symlinkSync("nowhere", join(box.home, `ledger.jsonl.${lock}.lock.sqlite-journal`));
      },
    });
    const base = mkdtempSync(join(tmpdir(), "ledger-o16a-unsafe-"));
    const box = join(base, "box");
    try {
      const { results, files } = play(spec, box, true);
      assert.deepEqual(results, [{ code: null, stdout: "defer", stderr: UNSAFE }]);
      build(spec, box);
      assert.deepEqual(files, tree(box));
    } finally {
      reset(box);
      rmSync(base, { recursive: true, force: true });
    }
  });

const REVERT = ["log", "--event", "revert", "--repo", "r", "--ref", "item-1", "--now", NOW];
await unsafeSidecar("write", pick());
await unsafeSidecar("write", rub());
await unsafeSidecar("write", [...REVERT, "--revert-sha", "a".repeat(40)]);
await unsafeSidecar("write", claimed(), { "ledger.jsonl": note + start });
await unsafeSidecar("retro", claimed(), { "ledger.jsonl": note + start });

await test("the duplicate check that decides a managed write runs under the writers' lock", () => {
  const base = mkdtempSync(join(tmpdir(), "ledger-o16a-lock-"));
  const real = join(base, "ledger.jsonl");
  const keys = { event: "select", repo: "r", ref: PHASE, role: "orchestrator" };
  const stored = JSON.stringify(keys) + "\n";
  const held: boolean[] = [];
  // Another writer appends the row right after the first look, as a lost race would.
  const logged = (): boolean => {
    const probe = tryLockDb(`${real}.write.lock.sqlite`);
    held.push(probe === undefined);
    probe?.release();
    const found = alreadyLogged(real, keys);
    if (held.length === 1) writeFileSync(real, stored, { flag: "a" });
    return found;
  };
  try {
    const target = { ledger: real, real, rotateAt: 0, check: () => undefined };
    const env = { cwd: base, assetsPath: "", env: { AO_HOST_ID: "h" }, skillVersion: "1.0.0" };
    assert.equal(
      writeOnce(target, () => stored, env, logged),
      false,
    );
    assert.deepEqual(held, [false, true]);
    assert.equal(readFileSync(real, "utf8"), stored);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
