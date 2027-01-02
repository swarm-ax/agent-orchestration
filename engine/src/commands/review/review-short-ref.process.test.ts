// #3391 + CRA R4a controls 4b/4c: bounded unverified-identity hold in native `review-round`,
// counterfactual proofs (parse errors, unrelated earlier holds, verified refs), plus end-to-end
// checks for `paths`, retained `ref_shadow` holds, and `lineage:` stderr warnings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const CLI = join(ROOT, "engine/src/cli.ts");
const FULL = "github.com/acme/orchard#7";
const NOW = "2026-12-30T10:00:00+00:00";
const scratch = mkdtempSync(join(tmpdir(), "review-short-ref-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

type Mode = "python" | "ts";
let seq = 0;
const TAIL = pythonRegex(String.raw` or(?:, .*)? run\Z`);
const SETS = pythonRegex(
  String.raw`set (ARG[0-9]+) to argument ([0-9]+) after orch\.py review-round`,
  "g",
);

function fixture(remote: string | null = "https://github.com/acme/orchard.git") {
  const base = join(scratch, String(seq++));
  const [home, work] = [join(base, "home"), join(base, "work")];
  const cfg = join(home, ".config/agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(work);
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(
    assets,
    [
      "version: 1",
      "preferences:",
      "  evidence_store:",
      "    enabled: false",
      "providers:",
      "  - id: claude",
      "    status: ok",
      "  - id: codex",
      "    status: ok",
      "",
    ].join("\n"),
  );
  // Strictly allowlisted env with isolated temp HOME / CODEX_HOME / CLAUDE_CONFIG_DIR.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: join(home, "codex"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local/state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_HOST_ID: "review-short-ref-fixture",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: NOW,
    GIT_COMMITTER_DATE: NOW,
    AO_OFFLINE: "1",
    AO_LEDGER_CACHE: "0",
    AO_NO_DAEMON: "1",
  };
  const git = (...args: string[]) => {
    const done = spawnSync("git", args, { cwd: work, env, encoding: "utf8" });
    assert.equal(done.status, 0, `git ${args.join(" ")}: ${done.stderr}`);
    return done.stdout.trim();
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  if (remote !== null) git("remote", "add", "origin", remote);
  const commit = (file: string, text: string) => {
    const full = join(work, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    git("add", ".");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  const from = commit("a.txt", "base\n");
  git("update-ref", "refs/remotes/origin/main", from);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const head = commit("src/a.ts", "export const a = 1;\n");
  const rows = () => (existsSync(ledger) ? readFileSync(ledger, "utf8") : "");
  const run = (mode: Mode, args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    const [program, script, modeEnv] =
      mode === "python"
        ? ["python3", ORCH, { AO_ENGINE: "python", AO_NATIVE: "0", _AO_HANDED_OFF: "1" }]
        : [process.execPath, CLI, { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }];
    const done = spawnSync(program, [script, ...args], {
      cwd: work,
      env: { ...env, ...modeEnv, ...extraEnv },
      encoding: "utf8",
    });
    return { rc: done.status, out: done.stdout, err: done.stderr };
  };
  return { home, cfg, work, assets, ledger, base: from, head, rows, run, git, commit, env };
}

type Fixture = ReturnType<typeof fixture>;

const round = (at: Fixture, ref: string, ...more: string[]) => [
  "review-round",
  "--ref",
  ref,
  "--run-id",
  "r1",
  "--result",
  "clean",
  "--reviewer",
  "codex:gpt-6-2-sol@high",
  "--implementer",
  "claude:claude-opus-5-5@high",
  "--base",
  at.base,
  "--head",
  at.head,
  "--evidence",
  "tests",
  "--now",
  NOW,
  ...more,
];

function commands(out: string, vars: NodeJS.ProcessEnv = {}): string[][] {
  const line = out.split("\n").find((text) => text.startsWith("action: ")) ?? "";
  const texts = line.split(" orch.py review-round ").slice(1);
  assert.ok(texts.length > 0, out);
  return texts.map((text) => {
    const command = text.replace(TAIL, "");
    const read = spawnSync(
      "bash",
      ["-c", `f() { printf '%s\\0' "$@"; }; f review-round ${command}`],
      { encoding: "utf8", env: { PATH: process.env.PATH, ...vars } },
    );
    assert.equal(read.status, 0, command + read.stderr);
    return read.stdout.split("\0").slice(0, -1);
  });
}

function printed(out: string): string[] {
  const found = commands(out);
  assert.equal(found.length, 1, out);
  return found[0] ?? [];
}

function assertUntouched(at: Fixture, label: string): void {
  assert.equal(at.rows(), "", `${label}: wrote ledger`);
  assert.equal(existsSync(at.ledger + ".reviews.lock.sqlite"), false, `${label}: created lock`);
  assert.equal(existsSync(at.ledger + ".write.lock.sqlite"), false, `${label}: created write lock`);
  assert.equal(existsSync(at.ledger + ".gates.json"), false, `${label}: created gates.json`);
  assert.equal(existsSync(join(at.cfg, "lineage.db")), false, `${label}: created lineage.db`);
}

void test("#3391: native review-round holds unverified short refs with zero effects and exact repair", () => {
  for (const ref of ["#7", "7", "PR-7", "pr-7", "orchard#7"]) {
    const at = fixture();
    const args = round(at, ref);
    const ts = at.run("ts", args);
    assert.equal(ts.rc, 3, `${ref}: ${ts.out}${ts.err}`);
    assert.equal(ts.err, "", `${ref}: stderr`);
    assert.ok(ts.out.startsWith("action: hold review-round; "), ts.out);
    assert.ok(ts.out.includes(`use ${FULL} in select, dispatch-check and land-check too`), ts.out);
    assertUntouched(at, ref);
    const repaired = printed(ts.out);
    assert.deepEqual(
      repaired,
      args.map((arg) => (arg === ref ? FULL : arg)),
    );
    // Running the printed repair command succeeds and records a verified row.
    const next = at.run("ts", repaired);
    assert.equal(next.rc, 0, `${ref} repair: ${next.out}${next.err}`);
    const row = JSON.parse(at.rows().trim()) as Record<string, unknown>;
    assert.equal(row.ref, FULL);
    assert.equal((row.ref_identity as Record<string, unknown>).kind, "pr");
  }
});

void test("#3391: --self with an unverified short ref holds with zero effects and runnable repair", () => {
  const at = fixture();
  const args = ["review-round", "--ref", "#7", "--self", "--run-id", "s1", "--now", NOW];
  const ts = at.run("ts", args);
  assert.equal(ts.rc, 3, ts.out + ts.err);
  assert.equal(ts.err, "");
  assertUntouched(at, "--self #7");
  const repaired = printed(ts.out);
  assert.deepEqual(
    repaired,
    args.map((arg) => (arg === "#7" ? FULL : arg)),
  );
  const next = at.run("ts", repaired);
  assert.equal(next.rc, 0, next.out + next.err);
  assert.notEqual(at.rows(), "");
});

void test("#3391: no-remote, foreign claim, and GitLab repairs all run and are not refused again", () => {
  const other = fixture("https://github.com/other/repo.git");
  const there = "github.com/other/repo#7";
  const gitlab = "https://gitlab.com/acme/orchard.git";
  const cases: [string | null, string][] = [
    [null, "#7"],
    [null, "PR-7"],
    ["https://github.com/acme/orchard.git", there],
    [gitlab, "#7"],
    [gitlab, "PR-7"],
  ];
  for (const [remote, ref] of cases) {
    const at = fixture(remote);
    const args = round(at, ref);
    const ts = at.run("ts", args);
    assert.equal(ts.rc, 3, `${String(remote)} ${ref}: ${ts.out}${ts.err}`);
    assert.equal(ts.err, "");
    assertUntouched(at, `${String(remote)} ${ref}`);
    const vars = { CHECKOUT: other.work, FULL_REF: there };
    for (const nextArgs of commands(ts.out, vars)) {
      const target = nextArgs.includes("--repo-dir") ? other : at;
      const adjusted = nextArgs.map((arg) =>
        arg === at.base ? target.base : arg === at.head ? target.head : arg,
      );
      if (existsSync(at.ledger)) writeFileSync(at.ledger, "");
      if (existsSync(other.ledger)) writeFileSync(other.ledger, "");
      const again = at.run("ts", adjusted);
      assert.equal(again.rc, 0, `${ref} -> ${adjusted.join(" ")}: ${again.out}${again.err}`);
    }
  }
});

void test("#3391: unprintable args and URL credentials are never echoed in the repair command", () => {
  const at = fixture();
  const oddDir = join(at.cfg, "two\nlines");
  mkdirSync(oddDir, { recursive: true });
  const oddLedger = join(oddDir, "ledger.jsonl");
  const args = [...round(at, "#7"), "--ledger", oddLedger];
  const ts = at.run("ts", args);
  assert.equal(ts.rc, 3, ts.out + ts.err);
  assert.ok(!ts.out.includes("two\nlines"), ts.out);
  const set: NodeJS.ProcessEnv = {};
  for (const [, name = "", index] of ts.out.matchAll(SETS)) set[name] = args[Number(index)];
  assert.equal(Object.keys(set).length, 1, ts.out);
  const next = commands(ts.out, set)[0] ?? [];
  assert.ok(next.includes(oddLedger), next.join(" "));
  assert.equal(at.run("ts", next).rc, 0);

  const cred = fixture();
  const secretArgs = round(cred, "https://u:secret@github.com/other/repo/pull/7");
  const credRes = cred.run("ts", secretArgs);
  assert.equal(credRes.rc, 3, credRes.out + credRes.err);
  assert.equal(credRes.err, "", `credential hold stderr must be empty: ${credRes.err}`);
  assert.ok(!credRes.out.includes("secret"), credRes.out);
  assertUntouched(cred, "credential URL");

  const query = fixture();
  const queryRes = query.run("ts", round(query, "https://github.com/other/repo/pull/7?tab=1#top"));
  assert.equal(queryRes.rc, 3, queryRes.out + queryRes.err);
  assert.equal(queryRes.err, "", `query hold stderr must be empty: ${queryRes.err}`);
  assertUntouched(query, "query/fragment URL");
});

void test("#3391: an already-started unverified item continues; a foreign repo's row does not exempt", () => {
  const at = fixture();
  const seed = at.run("python", round(at, "#7"));
  assert.equal(seed.rc, 0, seed.out + seed.err);
  const follow = round(at, "#7").map((arg) => (arg === "r1" ? "r2" : arg));
  const ts = at.run("ts", follow);
  // Already started under #7: #3391 must NOT hold (exit 3); TS defers to Python (local ref collision).
  assert.notEqual(ts.rc, 3, ts.out + ts.err);
  assert.ok(!ts.out.includes("names no verified repository"), ts.out);

  // A foreign repository's rangeless #7 row must NOT exempt this checkout.
  const isolated = fixture();
  const foreignRow =
    JSON.stringify({
      event: "review-round",
      repo: "other",
      ref: "#7",
      run_id: "r0",
      role: "reviewer",
      result: "clean",
      ts: NOW,
    }) + "\n";
  appendFileSync(isolated.ledger, foreignRow);
  const blocked = isolated.run("ts", round(isolated, "#7"));
  assert.equal(blocked.rc, 3, blocked.out + blocked.err);
  assert.ok(blocked.out.startsWith("action: hold review-round; "), blocked.out);
  assert.equal(isolated.rows(), foreignRow);
});

void test("counter-test (a): parse and argparse errors are NOT masked by #3391", () => {
  const at = fixture();
  const badCases: readonly (readonly string[])[] = [
    [...round(at, "#7"), "--not-a-real-option"],
    round(at, "#7").map((arg) => (arg === "clean" ? "bogus" : arg)),
    [...round(at, "#7"), "--r", "value"],
    [...round(at, "#7"), "--repo-dir"],
  ];
  for (const args of badCases) {
    const py = at.run("python", args);
    const ts = at.run("ts", args);
    assert.equal(py.rc, 2, args.join(" "));
    assert.notEqual(ts.rc, 3, `${args.join(" ")} masked by #3391: ${ts.out}`);
    assert.equal(ts.out, "", `${args.join(" ")} printed stdout: ${ts.out}`);
    assertUntouched(at, args.join(" "));
  }
});

void test("counter-test (b): unrelated earlier holds (cap, skill, admission, author conflict) are NOT masked", () => {
  // 1. --cap hold (0/3)
  const capFx = fixture();
  const capArgs = ["review-round", "--ref", "#7", "--cap", "--now", NOW];
  const capPy = capFx.run("python", capArgs);
  const capTs = capFx.run("ts", capArgs);
  assert.equal(capPy.rc, 3, capPy.out);
  assert.deepEqual(capTs, capPy);
  assert.ok(capTs.out.includes("review cap has not been reached (0/3)"), capTs.out);

  // 2. Skill version hold
  const skillFx = fixture();
  writeFileSync(join(skillFx.work, "AGENTS.md"), "## Orchestration\n- Skill-version: >=99.0.0\n");
  const skillArgs = round(skillFx, "#7");
  const skillPy = skillFx.run("python", skillArgs);
  const skillTs = skillFx.run("ts", skillArgs);
  assert.equal(skillPy.rc, 3, skillPy.out);
  assert.deepEqual(skillTs, skillPy);
  assert.ok(!skillTs.out.includes("names no verified repository"), skillTs.out);

  // 3. Admission hold (malformed ledger)
  const badLedgerFx = fixture();
  writeFileSync(badLedgerFx.ledger, "{bad json\n");
  const badPy = badLedgerFx.run("python", round(badLedgerFx, "#7"));
  const badTs = badLedgerFx.run("ts", round(badLedgerFx, "#7"));
  assert.equal(badPy.rc, 3, badPy.out);
  assert.deepEqual(badTs, badPy);
  assert.ok(!badTs.out.includes("names no verified repository"), badTs.out);

  // 4. Same-model own-thread author conflict in reviewIdentity
  const sameFx = fixture();
  const sameArgs = round(sameFx, "#7").map((arg) =>
    arg === "codex:gpt-6-2-sol@high" ? "claude:claude-opus-5-5@high" : arg,
  );
  const ownThread = { T3CODE_THREAD_ID: "r1" };
  const samePy = sameFx.run("python", sameArgs, ownThread);
  const sameTs = sameFx.run("ts", sameArgs, ownThread);
  assert.equal(samePy.rc, 1, samePy.out);
  assert.deepEqual(sameTs, samePy);
  assert.ok(!sameTs.out.includes("names no verified repository"), sameTs.out);

  // 5. Evidence/resolution failure inside recordReview dry pass (never masked by #3391)
  const authorFx = fixture();
  const authArgs = [...round(authorFx, "#7"), "--resolves", "missing-run"];
  const authPy = authorFx.run("python", authArgs);
  const authTs = authorFx.run("ts", authArgs);
  assert.equal(authPy.rc, 1, authPy.out);
  assert.deepEqual(authTs, authPy);
  assert.ok(!authTs.out.includes("names no verified repository"), authTs.out);

  // 6. Missing --run-id
  const noRunFx = fixture();
  const noRunArgs = round(noRunFx, "#7").filter((arg) => arg !== "--run-id" && arg !== "r1");
  const noRunPy = noRunFx.run("python", noRunArgs);
  const noRunTs = noRunFx.run("ts", noRunArgs);
  assert.equal(noRunPy.rc, 1, noRunPy.out);
  assert.deepEqual(noRunTs, noRunPy);

  // 7. Mandatory verification hold (UNEXECUTED: in --from-report) must NOT be overwritten by #3391
  const verPyFx = fixture();
  const verTsFx = fixture();
  const reportText = "VERDICT: clean\nUNEXECUTED: regression matrix\n";
  const pyReport = join(verPyFx.home, "report.md");
  const tsReport = join(verTsFx.home, "report.md");
  writeFileSync(pyReport, reportText);
  writeFileSync(tsReport, reportText);
  const verArgs = (fx: Fixture, reportPath: string) => [
    "review-round",
    "--ref",
    "#7",
    "--run-id",
    "r1",
    "--from-report",
    reportPath,
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--evidence",
    "tests",
    "--now",
    NOW,
  ];
  const verPy = verPyFx.run("python", verArgs(verPyFx, pyReport));
  const verTs = verTsFx.run("ts", verArgs(verTsFx, tsReport), {
    AO_NO_DAEMON: "0",
    AO_LINEAGE: "off",
  });
  assert.equal(verPy.rc, 3, verPy.out);
  assert.equal(verTs.rc, 3, verTs.out);
  assert.ok(!verTs.out.includes("names no verified repository"), verTs.out);
  assert.equal(
    verTs.out.replaceAll(verTsFx.home, "<HOME>").replaceAll(verTsFx.work, "<WORK>"),
    verPy.out.replaceAll(verPyFx.home, "<HOME>").replaceAll(verPyFx.work, "<WORK>"),
  );
  assert.equal(verTs.err, verPy.err);
  // Both sides must record review-round + gate rows and ledger.jsonl.gates.json.
  assert.equal(verTsFx.rows().trim().split("\n").length, 2, verTsFx.rows());
  assert.equal(verPyFx.rows().trim().split("\n").length, 2, verPyFx.rows());
  assert.equal(existsSync(verTsFx.ledger + ".gates.json"), true);
  assert.equal(existsSync(verPyFx.ledger + ".gates.json"), true);
});

void test("counter-test (b2): --land post-record holds are NOT replaced by #3391", () => {
  for (const [label, extra, expectTag] of [
    ["findings", ["--result", "findings", "--finding-class", "security=1"], "held:continue:"],
    ["regression", ["--result", "regression"], "held:redesign:"],
    ["clean", ["--result", "clean"], "held:landing-hold:"],
  ] as const) {
    const landPyFx = fixture();
    const landTsFx = fixture();
    const landArgs = (fx: Fixture) => [
      ...round(fx, "#7").filter((a, i, arr) => a !== "--result" && arr[i - 1] !== "--result"),
      ...extra,
      "--land",
      "--adapter",
      "github",
      "--risk",
      "low",
    ];
    const noLin = {
      AO_NO_DAEMON: "0",
      AO_LINEAGE: "off",
      GIT_CONFIG_GLOBAL: undefined,
      GIT_CONFIG_NOSYSTEM: undefined,
    };
    const landPy = landPyFx.run("python", landArgs(landPyFx), noLin);
    const landTs = landTsFx.run("ts", landArgs(landTsFx), noLin);
    assert.equal(landPy.rc, 3, `${label} py: ${landPy.out}`);
    assert.equal(landTs.rc, 3, `${label} ts: ${landTs.out}`);
    assert.ok(landTs.out.includes(expectTag), `${label}: ${landTs.out}`);
    assert.equal(
      landTs.out.replaceAll(landTsFx.home, "<H>").replaceAll(landTsFx.work, "<W>"),
      landPy.out.replaceAll(landPyFx.home, "<H>").replaceAll(landPyFx.work, "<W>"),
      label,
    );
    const evts = (fx: Fixture) =>
      fx
        .rows()
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as Record<string, unknown>).event);
    assert.deepEqual(evts(landTsFx), evts(landPyFx), label);
    assert.ok(evts(landTsFx).includes("review-round") && evts(landTsFx).includes("gate"), label);
  }
});

void test("counter-test (c): verified refs and local non-PR labels record normally", () => {
  for (const ref of [
    FULL,
    "acme/orchard#7",
    "https://github.com/acme/orchard/pull/7",
    "item-7",
    "my-plan",
  ]) {
    const pyFx = fixture();
    const tsFx = fixture();
    const py = pyFx.run("python", round(pyFx, ref));
    const ts = tsFx.run("ts", round(tsFx, ref));
    assert.equal(py.rc, 0, `${ref} py: ${py.out}${py.err}`);
    assert.equal(ts.rc, 0, `${ref} ts: ${ts.out}${ts.err}`);
    assert.equal(ts.out, py.out, ref);
    assert.equal(
      ts.err,
      "lineage: v1 r1 without cross-PR lineage (AO_NO_DAEMON=1 turns lineage off)\n",
      ref,
    );
  }
});

void test("R4a control 4c: paths on blocking findings only, no permission change, no spurious lineage stderr", () => {
  // Blocking finding adds normalized bounded paths; Python land-check holds identically.
  const at = fixture();
  const blocking = [
    ...round(at, FULL).map((arg) => (arg === "clean" ? "findings" : arg)),
    "--finding-class",
    "security=1",
  ];
  const ts = at.run("ts", blocking);
  assert.equal(ts.rc, 0, ts.out + ts.err);
  const row = JSON.parse(at.rows().trim().split("\n")[0] ?? "") as Record<string, unknown>;
  assert.deepEqual(row.paths, ["src/a.ts"]);
  const land = at.run("python", [
    "land-check",
    "--ref",
    FULL,
    "--risk",
    "low",
    "--base",
    at.base,
    "--head",
    at.head,
    "--now",
    NOW,
  ]);
  assert.equal(land.rc, 3, land.out + land.err);

  // Clean round adds NO paths.
  const cleanFx = fixture();
  assert.equal(cleanFx.run("ts", round(cleanFx, FULL)).rc, 0);
  const cleanRow = JSON.parse(cleanFx.rows().trim().split("\n")[0] ?? "") as Record<
    string,
    unknown
  >;
  assert.equal(Object.hasOwn(cleanRow, "paths"), false);

  // Rangeless --cap --close-and-redesign emits NO spurious lineage stderr warning.
  const closeFx = fixture();
  writeFileSync(
    closeFx.assets,
    "version: 1\npreferences:\n  review:\n    max_rounds: 1\n    on_cap: ask\n",
  );
  const r1 = closeFx.run(
    "ts",
    [
      "review-round",
      "--ref",
      FULL,
      "--run-id",
      "r1",
      "--result",
      "findings",
      "--finding-class",
      "security=1",
      "--now",
      NOW,
    ],
    { AO_NO_DAEMON: "0" },
  );
  assert.equal(r1.rc, 0, r1.out + r1.err);
  const capClose = closeFx.run(
    "ts",
    ["review-round", "--ref", FULL, "--cap", "--close-and-redesign", "--now", NOW],
    { AO_NO_DAEMON: "0" },
  );
  assert.equal(capClose.rc, 0, capClose.out + capClose.err);
  assert.equal(capClose.err, "", capClose.err);

  // Retained cross-repo shadow / moved-run / repo_aliases holds stay intact (NOT blanket-retired).
  const aliasFx = fixture();
  writeFileSync(
    aliasFx.assets,
    "version: 1\npreferences:\n  ledger:\n    repo_aliases:\n      legacy-orchard: orchard\n",
  );
  writeFileSync(
    aliasFx.ledger,
    JSON.stringify({
      event: "review-round",
      repo: "legacy-orchard",
      ref: "topic",
      run_id: "a:b",
      role: "reviewer",
      result: "findings",
      finding_classes: { security: 1 },
      base: aliasFx.base,
      head: aliasFx.head,
      ts: NOW,
    }) + "\n",
  );
  const movedArgs = round(aliasFx, "topic").map((arg) => (arg === "r1" ? "a%3Ab" : arg));
  const movedPy = aliasFx.run("python", movedArgs);
  const movedTs = aliasFx.run("ts", movedArgs);
  assert.equal(movedPy.rc, 1, movedPy.out);
  assert.equal(movedTs.rc, 1, movedTs.out);
  assert.equal(movedTs.out, movedPy.out);
});
