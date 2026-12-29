// `scope --ref` labels that Python files under a cleaned key with a local identity.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { tree } from "../../slice-router/host-shape/tree.ts";
import { underReviewsLock } from "./reviews-lock.ts";
import { runScopeCommand } from "./scope-cli.ts";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-ref-"));
after(() => rmSync(box, { recursive: true, force: true }));
const home = join(box, "home");
const repo = join(box, "widget");
mkdirSync(home);
mkdirSync(repo);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
git("-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "-b", "main", "--template=");
git("config", "--local", "maintenance.auto", "false");
git("config", "--local", "gc.auto", "0");
git("commit", "-q", "--allow-empty", "-m", "base");
const base = git("rev-parse", "HEAD");
git("commit", "-q", "--allow-empty", "-m", "head");
const head = git("rev-parse", "HEAD");
git("remote", "add", "origin", "https://github.com/acme/widget.git");

let boxes = 0;
function run(ref: string, ledger: string, effort = "high", callerEnv = env) {
  const argv = [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--ledger",
    ledger,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    `claude:claude-opus-5-5@${effort}`,
  ];
  return { argv, result: runScopeCommand(argv, { cwd: repo, env: callerEnv }) };
}
function seeded(rows: readonly object[], locked = true): string {
  const path = join(box, `ledger-${String(boxes++)}.jsonl`);
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  if (locked) underReviewsLock(realpathSync(path), undefined, () => undefined);
  // The write lock is the same one-table guard database.
  if (locked) copyFileSync(`${path}.reviews.lock.sqlite`, `${path}.write.lock.sqlite`);
  return path;
}
type Row = Record<string, unknown>;
const rows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);

const local = (id: string) => ({ version: 1, kind: "local", namespace: "widget", local_id: id });
const WIRED: readonly (readonly [string, string, object])[] = [
  ["item 1", "item-1", local("item 1")],
  ["wave 3 retro", "wave-3-retro", local("wave 3 retro")],
  ["my_task b-2", "my_task-b-2", local("my_task b-2")],
];

for (const [ref, filed, identity] of WIRED)
  void test(`scope files --ref ${ref} as ${filed}`, () => {
    const path = seeded([]);
    const { result } = run(ref, path);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(
      result.stdout,
      `implementation receipt: ${filed} ${base}..${head}; implementer anthropic\naction: ok\n`,
    );
    const [row, ...more] = rows(path);
    assert.deepEqual([more.length, row?.ref, row?.ref_identity], [0, filed, identity]);
  });

void test("scope repeats a plain label once and refuses another author", () => {
  const path = seeded([]);
  const first = run("item 1", path).result;
  assert.deepEqual(run("item 1", path).result, first);
  const other = run("item 1", path, "low").result;
  assert.equal(other.status === "handled" && other.exitCode, 1);
  assert.equal(rows(path).length, 1);
});

const receipt = (ref: string, identity?: object, event = "implementation") => ({
  event,
  repo: "widget",
  ref,
  base,
  head,
  ...(identity === undefined ? {} : { ref_identity: identity }),
});
const ITEM = "github.com/acme/widget#12";
const forge = {
  version: 1,
  authority: "github.com",
  repo_path: "acme/widget",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/acme/widget" },
};
const capped = [{ ...receipt(ITEM, forge, "review-cap"), decision: "close-and-redesign" }];
const planned = [
  receipt("topic", local("topic")),
  { ...receipt("topic", local("topic"), "review-round"), result: "clean" },
];
// Spellings Python may read as a forge item, or whose repeat it does not recognise.
const UNPROVEN = [
  "acme/widget/pull/12",
  "acme/widget/issues/12",
  "acme-widget-pull-12",
  "acme widget pull 12",
  "a pull b",
  "a_b issues",
  "item",
  "acme/widget",
  "fix/x",
  "a\\b",
  "github.com widget",
  "x@y",
  "a?b",
  "fix:x",
  "v1.2 rc",
  "a  b",
  "é x",
  "a\u00a0b",
  "a\u200bb",
  "a\tb",
  " pad ",
  "x#1",
  "#12",
  "12",
  "pr-3",
  "PR 3",
  "acme/widget#4",
  "x".repeat(64),
];
const DEFERRED: readonly (readonly [string, readonly object[]])[] = [
  ["a b", [receipt("a-b", local("a b c"))]],
  ["a-b", [receipt("a-b", local("a b"))]],
  ["a b", [receipt("a-b")]],
  ["a b", [receipt("a b")]],
  ["a b", [receipt("old", local("a b"))]],
  ["a-b", [receipt("a b", undefined, "review-cap")]],
  ["a b", [receipt("a_b", local("a//b"), "review-round")]],
  ["acme/widget#4", [receipt("acme/widget#4", undefined, "implementation")]],
  ["github.com/acme/widget#12", [receipt("github.com/acme/other#12", forge, "review-round")]],
  [
    "github.com/acme/widget#12",
    [
      {
        event: "review-cap",
        repo: "other",
        ref: "#012",
        base,
        head,
        decision: "close-and-redesign",
        ref_identity: {
          version: 1,
          kind: "unverified",
          item_kind: "unknown",
          item_id: "012",
          claim: "",
        },
      },
    ],
  ],
  [
    "github.com/acme/widget#12",
    [
      {
        event: "review-cap",
        repo: "other",
        ref: "github.com/acme/other#012",
        base,
        head,
        decision: "close-and-redesign",
        ref_identity: { ...forge, repo_path: "acme/other", item_id: "012" },
      },
    ],
  ],
];
void test("scope defers colliding and plan-overlapping spellings without writing", () => {
  for (const [ref, seed] of DEFERRED) {
    const path = seeded(seed);
    const before = readFileSync(path, "utf8");
    assert.equal(run(ref, path).result.status, "defer", JSON.stringify(ref));
    assert.equal(readFileSync(path, "utf8"), before, ref);
  }
});

const DRIVER = String.raw`
import contextlib, io, json, sys, uuid
sys.path.insert(0, sys.argv[1])
uuid.uuid4 = lambda: uuid.UUID(hex="0" * 32)
import orch
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = orch.main(json.loads(sys.argv[2]))
sys.stdout.write(json.dumps([code, out.getvalue()]))
`;

const HISTORY: readonly (readonly object[])[] = [
  [],
  [receipt("topic", local("topic")), receipt("topic", local("topic"), "review-round")],
  [receipt("legacy", undefined, "select"), receipt("#7", undefined, "review-round")],
  [receipt("a-b", local("a-b"), "review-round"), receipt("pr-9", undefined, "complete")],
];

function python(argv: readonly string[]): unknown {
  const py = spawnSync("python3", ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv])], {
    cwd: repo,
    env: { ...env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout) as unknown;
}
const stable = (all: Row[]) => all.map((row) => ({ ...row, idempotency_key: undefined }));

void test("every label the port answers matches Python, first and repeated, over history", () => {
  let handled = 0;
  for (const ref of [...WIRED.map(([label]) => label), ...UNPROVEN])
    for (const history of [...HISTORY, capped, planned]) {
      const path = seeded(history);
      const { argv, result } = run(ref, path);
      if (result.status === "defer") continue;
      const again = run(ref, path).result;
      if (again.status === "defer") continue;
      handled++;
      const written = rows(path).slice(history.length);
      writeFileSync(path, history.map((row) => `${JSON.stringify(row)}\n`).join(""));
      const got = [result, again].map((one) => [one.exitCode, one.stdout]);
      assert.deepEqual(got, [python(argv), python(argv)], `${JSON.stringify(ref)} ${path}`);
      assert.deepEqual(stable(written), stable(rows(path).slice(history.length)), ref);
    }
  assert.ok(handled >= WIRED.length * 4, String(handled));
});

void test("new ledger and missing, uninitialised, WAL and orphan sidecar locks are handled", () => {
  for (const kind of ["new ledger", "missing", "uninitialised", "WAL", "orphan"]) {
    const path =
      kind === "new ledger" ? join(box, `absent-${String(boxes++)}.jsonl`) : seeded([], false);
    const lock = `${path}.reviews.lock.sqlite`;
    if (kind === "uninitialised") writeFileSync(lock, "", { mode: 0o600 });
    if (kind === "WAL") {
      underReviewsLock(realpathSync(path), undefined, () => undefined);
      const db = new DatabaseSync(lock);
      db.exec("PRAGMA journal_mode=WAL");
      db.close();
      chmodSync(lock, 0o600);
    }
    if (kind === "orphan") writeFileSync(`${lock}-wal`, "", { mode: 0o600 });
    assert.equal(run("item 1", path).result.status, "handled", kind);
    assert.equal(rows(path)[0]?.ref, "item-1", kind);
  }
});

void test("unsafe lock sidecars defer before any file is changed", () => {
  for (const lock of ["reviews", "write"]) {
    const path = seeded([], false);
    const sidecar = `${path}.${lock}.lock.sqlite-wal`;
    writeFileSync(sidecar, "unsafe", { mode: 0o644 });
    chmodSync(sidecar, 0o644);
    const before = tree(box);
    const { argv, result } = run("item 1", path);
    const typed = [...argv];
    assert.equal(result.status, "defer");
    assert.deepEqual(argv, typed);
    assert.deepEqual(tree(box), before);
  }
});

void test("collision and unsupported rotation defer without creating a lock", () => {
  for (const kind of ["collision", "rotation", "rollup"]) {
    const path = seeded(kind === "collision" ? [receipt("a-b", local("a-b"))] : [], false);
    if (kind === "rotation") writeFileSync(`${path}.order`, "segment");
    if (kind === "rollup") {
      writeFileSync(path, "\n".repeat(2 * 1024 * 1024));
      writeFileSync(`${path}.rollup`, "");
    }
    const before = tree(box);
    const { result } = run("a b", path);
    assert.equal(result.status, "defer", kind);
    assert.deepEqual(tree(box), before, kind);
  }
});

const NON_LOCAL_REFS = [
  "github.com/acme/widget#12",
  "GitHub.com/Acme/Widget#12",
  "acme/widget#12",
  "forge.example/team/example#7",
  "forge.example/test/./checkout#41",
  "forge.example:99999/test/checkout#42",
  "forge.example/test//checkout#43",
  "o/r",
  "#12",
  "12",
  "pr-3",
  "PR 3",
];

void test("non-local refs match Python on empty ledger with AO_ALLOW_PYTHON=0", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  for (const ref of NON_LOCAL_REFS) {
    const path = seeded([]);
    const argv = [
      "--base",
      base,
      "--head",
      head,
      "--ref",
      ref,
      "--ledger",
      path,
      "--now",
      "2026-12-01T00:00:00Z",
      "--author-role",
      "implementer",
      "--author",
      "claude:claude-opus-5-5@high",
    ];
    const result = runScopeCommand(argv, { cwd: repo, env: noPy });
    assert.equal(result.status, "handled", `${ref}: ${JSON.stringify(result)}`);
    const written = rows(path);
    writeFileSync(path, "");
    assert.deepEqual([result.exitCode, result.stdout], python(argv), ref);
    assert.deepEqual(stable(written), stable(rows(path)), ref);
  }
});

void test("verified forge item handles repeat, conflict, and prior ranges natively", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const ref = "github.com/acme/widget#12";
  const path = seeded([
    receipt(ref, forge, "review-round"),
    { ...receipt(ref, forge, "review-round"), result: "findings" },
  ]);
  const argv = (effort: string) => [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    `claude:claude-opus-5-5@${effort}`,
  ];
  const first = runScopeCommand(argv("high"), { cwd: repo, env: noPy });
  const repeat = runScopeCommand(argv("high"), { cwd: repo, env: noPy });
  const conflict = runScopeCommand(argv("low"), { cwd: repo, env: noPy });
  assert.equal(first.status, "handled");
  assert.deepEqual(repeat, first);
  assert.equal(conflict.status, "handled");
  assert.equal(conflict.exitCode, 1);
  const written = rows(path).slice(2);
  writeFileSync(
    path,
    [
      receipt(ref, forge, "review-round"),
      { ...receipt(ref, forge, "review-round"), result: "findings" },
    ]
      .map((r) => `${JSON.stringify(r)}\n`)
      .join(""),
  );
  assert.deepEqual([first.exitCode, first.stdout], python(argv("high")));
  assert.deepEqual(stable(written), stable(rows(path).slice(2)));
  assert.deepEqual([conflict.exitCode, conflict.stdout], python(argv("low")));
});

void test("plan_refsw blocks same-repo and aliased-repo overlaps matching Python", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const aliasAssets = join(box, "alias-assets.yaml");
  writeFileSync(
    aliasAssets,
    "preferences:\n  ledger:\n    repo_aliases:\n      old-widget: widget\n",
  );
  const localOld = { version: 1, kind: "local", namespace: "old-widget", local_id: "topic" };
  const cases: readonly (readonly [string, readonly object[], readonly string[]])[] = [
    ["github.com/acme/widget#12", planned, []],
    ["#12", planned, []],
    ["pr-3", planned, []],
    [
      "github.com/acme/widget#12",
      [
        { ...receipt("topic", localOld), repo: "old-widget" },
        { ...receipt("topic", localOld, "review-round"), repo: "old-widget", result: "clean" },
      ],
      ["--assets", aliasAssets],
    ],
    [
      "github.com/acme/widget#12",
      [
        { ...receipt("topic", localOld), repo: "old-widget" },
        { ...receipt("topic", local("topic"), "review-round"), result: "clean" },
      ],
      ["--assets", aliasAssets],
    ],
  ];
  for (const [ref, seed, extra] of cases) {
    const path = seeded(seed);
    const before = readFileSync(path, "utf8");
    const argv = [
      "--base",
      base,
      "--head",
      head,
      "--ref",
      ref,
      "--ledger",
      path,
      "--now",
      "2026-12-01T00:00:00Z",
      "--author-role",
      "implementer",
      "--author",
      "claude:claude-opus-5-5@high",
      ...extra,
    ];
    const result = runScopeCommand(argv, { cwd: repo, env: noPy });
    assert.equal(result.status, "handled", `${ref}: ${JSON.stringify(result)}`);
    assert.equal(result.exitCode, 3, ref);
    assert.equal(readFileSync(path, "utf8"), before, ref);
    assert.deepEqual([result.exitCode, result.stdout], python(argv), ref);
  }
});

void test("scope overlap hands off the catalog selected by the caller's skill directory", () => {
  const skill = join(box, "installed skill");
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nversion: 1.0.0\n---\n");
  copyFileSync(resolve(scripts, "../catalog.yaml"), join(skill, "catalog.yaml"));
  const ledger = seeded(planned);
  const before = readFileSync(ledger, "utf8");
  const callerEnv = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0", AO_SKILL_DIR: skill };
  const { argv, result } = run(ITEM, ledger, "high", callerEnv);
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.deepEqual(
    [result.exitCode, result.stdout],
    python([...argv, "--catalog", `${skill}/scripts/../catalog.yaml`]),
  );
  assert.equal(readFileSync(ledger, "utf8"), before);
});

void test("cross-repo review-cap #012 blocks #12 in Python and defers without writing in TS", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const capRows = [
    {
      event: "review-cap",
      repo: "other",
      ref: "#012",
      base,
      head,
      decision: "close-and-redesign",
      ref_identity: {
        version: 1,
        kind: "unverified",
        item_kind: "unknown",
        item_id: "012",
        claim: "",
      },
    },
  ];
  const path = seeded(capRows);
  const before = readFileSync(path, "utf8");
  const argv = [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    "github.com/acme/widget#12",
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
  ];
  const result = runScopeCommand(argv, { cwd: repo, env: noPy });
  assert.equal(result.status, "defer");
  assert.equal(readFileSync(path, "utf8"), before);
  const py = spawnSync("python3", ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv])], {
    cwd: repo,
    env: { ...env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stderr);
  assert.equal((JSON.parse(py.stdout) as [number, string])[0], 3);
  assert.equal(readFileSync(path, "utf8"), before);
});

void test("--full --ref '#12' and other unverified refs match Python with AO_ALLOW_PYTHON=0", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const makeArgv = (ref: string, path: string, effort = "high") => [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    `claude:claude-opus-5-5@${effort}`,
    "--full",
  ];
  for (const ref of ["#12", "#012", "acme/other#12"]) {
    const path = seeded([]);
    const first = runScopeCommand(makeArgv(ref, path), { cwd: repo, env: noPy });
    assert.equal(first.status, "handled", ref);
    assert.equal(first.exitCode, 0, ref);
    const written = rows(path);
    writeFileSync(path, "");
    assert.deepEqual([first.exitCode, first.stdout], python(makeArgv(ref, path)), ref);
    assert.deepEqual(stable(written), stable(rows(path)), ref);
  }
  const repPath = seeded([]);
  const first = runScopeCommand(makeArgv("#12", repPath), { cwd: repo, env: noPy });
  const repeat = runScopeCommand(makeArgv("#12", repPath), { cwd: repo, env: noPy });
  const conflict = runScopeCommand(makeArgv("#12", repPath, "low"), { cwd: repo, env: noPy });
  const repWritten = rows(repPath);
  writeFileSync(repPath, "");
  assert.deepEqual(
    [first, repeat, conflict].map((r) => (r.status === "handled" ? [r.exitCode, r.stdout] : r)),
    [
      python(makeArgv("#12", repPath)),
      python(makeArgv("#12", repPath)),
      python(makeArgv("#12", repPath, "low")),
    ],
  );
  assert.deepEqual(stable(repWritten), stable(rows(repPath)));
});

void test("non-local remote with +443 port and alternate verified spellings match Python", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const makeArgv = (ref: string, path: string) => [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
  ];
  const plusDir = join(box, "plus443");
  mkdirSync(plusDir);
  const pg = (...args: string[]) =>
    execFileSync("git", args, { cwd: plusDir, env, encoding: "utf8" }).trim();
  pg("-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "-b", "main", "--template=");
  pg("config", "--local", "maintenance.auto", "false");
  pg("config", "--local", "gc.auto", "0");
  pg("commit", "-q", "--allow-empty", "-m", "base");
  const pb = pg("rev-parse", "HEAD");
  pg("commit", "-q", "--allow-empty", "-m", "head");
  const ph = pg("rev-parse", "HEAD");
  pg("remote", "add", "origin", "https://github.com:+443/acme/widget.git");
  const pPath = seeded([]);
  const pArgv = [
    "--base",
    pb,
    "--head",
    ph,
    "--ref",
    "github.com/acme/widget#12",
    "--ledger",
    pPath,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
  ];
  const pRes = runScopeCommand(pArgv, { cwd: plusDir, env: noPy });
  assert.equal(pRes.status, "handled");
  assert.equal(pRes.exitCode, 0);
  const pWritten = rows(pPath);
  writeFileSync(pPath, "");
  const pPy = spawnSync("python3", ["-c", DRIVER, scripts, JSON.stringify(["scope", ...pArgv])], {
    cwd: plusDir,
    env: { ...env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.equal(pPy.status, 0, pPy.stderr);
  assert.deepEqual([pRes.exitCode, pRes.stdout], JSON.parse(pPy.stdout));
  assert.deepEqual(stable(pWritten), stable(rows(pPath)));

  const implRow = {
    ...receipt(ITEM, forge),
    role: "implementer",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    family: "anthropic",
    ts: "2026-12-01T00:00:00+00:00",
  };
  const rrRow = { ...receipt(ITEM, forge, "review-round"), result: "clean" };
  for (const [seed, alt, code] of [
    [[implRow], "acme/widget#12", 1],
    [[implRow], "GitHub.com/Acme/Widget#12", 1],
    [[rrRow], "acme/widget#12", 0],
    [[rrRow], "GitHub.com/Acme/Widget#12", 0],
  ] as const) {
    const path = seeded(seed);
    const res = runScopeCommand(makeArgv(alt, path), { cwd: repo, env: noPy });
    assert.equal(res.status, "handled", alt);
    assert.equal(res.exitCode, code, alt);
    const written = rows(path).slice(seed.length);
    writeFileSync(path, seed.map((r) => `${JSON.stringify(r)}\n`).join(""));
    assert.deepEqual([res.exitCode, res.stdout], python(makeArgv(alt, path)), alt);
    assert.deepEqual(stable(written), stable(rows(path).slice(seed.length)), alt);
  }
});

void test("r2 plan_refsw parity: uppercase SHA, prior PR receipt, duplicate local impls", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const makeArgv = (ref: string, path: string) => [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
  ];
  const implRow = {
    ...receipt(ITEM, forge),
    role: "implementer",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    family: "anthropic",
    ts: "2026-12-01T00:00:00+00:00",
  };
  const handled: readonly (readonly [string, string, readonly object[], number])[] = [
    [
      "upper impl base",
      ITEM,
      [
        { ...receipt("topic", local("topic")), base: base.toUpperCase() },
        { ...receipt("topic", local("topic"), "review-round"), result: "clean" },
      ],
      3,
    ],
    [
      "upper review head",
      ITEM,
      [
        receipt("topic", local("topic")),
        {
          ...receipt("topic", local("topic"), "review-round"),
          head: head.toUpperCase(),
          result: "clean",
        },
      ],
      3,
    ],
    [
      "upper both rows",
      ITEM,
      [
        { ...receipt("topic", local("topic")), base: base.toUpperCase(), head: head.toUpperCase() },
        {
          ...receipt("topic", local("topic"), "review-round"),
          base: base.toUpperCase(),
          head: head.toUpperCase(),
          result: "clean",
        },
      ],
      3,
    ],
    ["prior PR before plan", ITEM, [implRow, ...planned], 0],
    ["prior PR after plan", ITEM, [...planned, implRow], 3],
    ["alt PR before plan", "acme/widget#12", [implRow, ...planned], 1],
    ["alt PR after plan", "acme/widget#12", [...planned, implRow], 3],
  ];
  for (const [label, ref, seed, code] of handled) {
    const path = seeded(seed);
    const before = readFileSync(path, "utf8");
    const res = runScopeCommand(makeArgv(ref, path), { cwd: repo, env: noPy });
    assert.equal(res.status, "handled", label);
    assert.equal(res.exitCode, code, label);
    assert.equal(readFileSync(path, "utf8"), before, label);
    assert.deepEqual([res.exitCode, res.stdout], python(makeArgv(ref, path)), label);
  }
  const dupSeed = [receipt("topic", local("topic")), ...planned];
  const dupPath = seeded(dupSeed);
  const dupBefore = readFileSync(dupPath, "utf8");
  const dupRes = runScopeCommand(makeArgv(ITEM, dupPath), { cwd: repo, env: noPy });
  assert.equal(dupRes.status, "defer");
  assert.equal(readFileSync(dupPath, "utf8"), dupBefore);
  const [pyCode, pyOut] = python(makeArgv(ITEM, dupPath)) as [number, string];
  assert.equal(pyCode, 3);
  assert.ok(pyOut.includes("name the canonical project"), pyOut);
  assert.equal(readFileSync(dupPath, "utf8"), dupBefore);
});

void test("r3 norm() matches Python str.strip() for U+0085 and U+FEFF on local review-round base", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const makeArgv = (path: string) => [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ITEM,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
  ];
  for (const [label, prefix, code] of [
    ["U+0085 stripped", "\u0085", 3],
    ["U+FEFF kept", "\ufeff", 0],
  ] as const) {
    const seed = [
      receipt("topic", local("topic")),
      {
        ...receipt("topic", local("topic"), "review-round"),
        base: `${prefix}${base}`,
        result: "clean",
      },
    ];
    const path = seeded(seed);
    const before = seed.map((r) => `${JSON.stringify(r)}\n`).join("");
    const res = runScopeCommand(makeArgv(path), { cwd: repo, env: noPy });
    assert.equal(res.status, "handled", label);
    assert.equal(res.exitCode, code, label);
    const written = rows(path).slice(seed.length);
    writeFileSync(path, before);
    assert.deepEqual([res.exitCode, res.stdout], python(makeArgv(path)), label);
    assert.deepEqual(stable(written), stable(rows(path).slice(seed.length)), label);
  }
});

void test("F1 independent boundary: different-range PR impls and F2 invalid plan rows", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const dir = join(box, "f1");
  mkdirSync(dir);
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  g("-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "-b", "main", "--template=");
  g("config", "--local", "maintenance.auto", "false");
  g("config", "--local", "gc.auto", "0");
  const cs: string[] = [];
  for (let i = 0; i < 4; i++) {
    g("commit", "-q", "--allow-empty", "-m", `c${String(i)}`);
    cs.push(g("rev-parse", "HEAD"));
  }
  const [c0, c1, c2, c3] = cs as [string, string, string, string];
  g("remote", "add", "origin", "https://github.com/acme/widget.git");
  const rec = (ref: string, id: object, b: string, hd: string, ev = "implementation") => ({
    event: ev,
    repo: "widget",
    ref,
    base: b,
    head: hd,
    ref_identity: id,
  });
  const pr = (b: string, hd: string) => ({
    ...rec(ITEM, forge, b, hd),
    role: "implementer",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    family: "anthropic",
    ts: "2026-12-01T00:00:00+00:00",
  });
  const plan = [
    rec("topic", local("topic"), c1, c3),
    { ...rec("topic", local("topic"), c1, c3, "review-round"), result: "clean" },
  ];
  const makeArgv = (ref: string, path: string) => [
    "--base",
    c1,
    "--head",
    c3,
    "--ref",
    ref,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
  ];
  const pyAt = (argv: readonly string[]) => {
    const out = spawnSync("python3", ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv])], {
      cwd: dir,
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
    });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout) as [number, string];
  };
  const handled: readonly (readonly [string, string, readonly object[], number, number])[] = [
    ["PR c1..c3 before plan", ITEM, [pr(c1, c3), ...plan], 0, 3],
    ["PR c0..c1 before plan", ITEM, [pr(c0, c1), ...plan], 0, 4],
    ["PR c0..c2 after plan", ITEM, [...plan, pr(c0, c2)], 0, 4],
    ["PR c0..c1 after plan", ITEM, [...plan, pr(c0, c1)], 0, 4],
    ["PR c0..c1 before plan, acme/widget#12", "acme/widget#12", [pr(c0, c1), ...plan], 0, 4],
    ["Control: PR c1..c3 after plan", ITEM, [...plan, pr(c1, c3)], 3, 3],
  ];
  for (const [label, ref, seed, code, finalCount] of handled) {
    const path = seeded(seed);
    const before = seed.map((r) => `${JSON.stringify(r)}\n`).join("");
    const res = runScopeCommand(makeArgv(ref, path), { cwd: dir, env: noPy });
    assert.equal(res.status, "handled", label);
    assert.equal(res.exitCode, code, label);
    if (label.includes("acme/widget#12"))
      assert.ok(
        res.stdout.startsWith("advisory: acme/widget#12 (scope) current=distinct shadow=same\n"),
      );
    const written = rows(path).slice(seed.length);
    assert.equal(rows(path).length, finalCount, label);
    writeFileSync(path, before);
    assert.deepEqual([res.exitCode, res.stdout], pyAt(makeArgv(ref, path)), label);
    assert.deepEqual(stable(written), stable(rows(path).slice(seed.length)), label);
  }
  const deferred: readonly (readonly [string, readonly object[]])[] = [
    ["PR c1..c2 after plan (same base, different head)", [...plan, pr(c1, c2)]],
    [
      "F2 plan row missing repo",
      [
        { event: "implementation", ref: "topic", base: c1, head: c3, ref_identity: local("topic") },
        { ...rec("topic", local("topic"), c1, c3, "review-round"), result: "clean" },
      ],
    ],
    [
      "F2 plan row ref != local_id",
      [
        rec("other", local("topic"), c1, c3),
        { ...rec("topic", local("topic"), c1, c3, "review-round"), result: "clean" },
      ],
    ],
  ];
  for (const [label, seed] of deferred) {
    const path = seeded(seed);
    const before = readFileSync(path, "utf8");
    const res = runScopeCommand(makeArgv(ITEM, path), { cwd: dir, env: noPy });
    assert.equal(res.status, "defer", label);
    assert.equal(readFileSync(path, "utf8"), before, label);
    const [pyCode] = pyAt(makeArgv(ITEM, path));
    assert.equal(pyCode, 0, label);
  }
});

void test("r1 findings F1-F6 parity and defers with non-GitHub remote", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const dir = join(box, "r1-f1-f6");
  mkdirSync(dir);
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  g("-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "-b", "main", "--template=");
  g("config", "--local", "maintenance.auto", "false");
  g("config", "--local", "gc.auto", "0");
  const cs: string[] = [];
  for (let i = 0; i < 4; i++) {
    g("commit", "-q", "--allow-empty", "-m", `c${String(i)}`);
    cs.push(g("rev-parse", "HEAD"));
  }
  const [c0, c1, , c3] = cs as [string, string, string, string];
  g("remote", "add", "origin", "https://github.com/acme/widget.git");
  g("remote", "add", "gl", "https://forge.example/team/example.git");
  const impl = (ref: string, id: object, b: string, hd: string) => ({
    event: "implementation",
    repo: "widget",
    ref,
    base: b,
    head: hd,
    ref_identity: id,
    role: "implementer",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    family: "anthropic",
    ts: "2026-12-01T00:00:00+00:00",
  });
  const plan = [
    {
      event: "implementation",
      repo: "widget",
      ref: "topic",
      base: c1,
      head: c3,
      ref_identity: local("topic"),
    },
    {
      event: "review-round",
      repo: "widget",
      ref: "topic",
      base: c1,
      head: c3,
      ref_identity: local("topic"),
      result: "clean",
    },
  ];
  const gh = {
    version: 1,
    authority: "github.com",
    repo_path: "acme/widget",
    kind: "pr",
    item_id: "12",
    proof: { fetch: "github.com/acme/widget" },
  };
  const gl = {
    version: 1,
    authority: "forge.example",
    repo_path: "team/example",
    kind: "unknown",
    item_id: "7",
    proof: { fetch: "forge.example/team/example" },
  };
  const oth = {
    version: 1,
    kind: "unverified",
    item_kind: "unknown",
    item_id: "12",
    claim: "acme/other",
  };
  const pr5 = { ...local("PR-5"), external: "unverified" };
  const lead = { ...gh, item_id: "012" };
  const alpha = { ...gh, item_id: "abc" };
  const cap = {
    event: "review-cap",
    repo: "widget",
    ref: "acme/widget#12",
    base: c0,
    head: c1,
    ref_identity: gh,
    decision: "close-and-redesign",
  };
  const makeArgv = (ref: string, path: string, extra: readonly string[] = []) => [
    "--base",
    c1,
    "--head",
    c3,
    "--ref",
    ref,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
    ...extra,
  ];
  const pyAt = (argv: readonly string[]) => {
    const out = spawnSync("python3", ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv])], {
      cwd: dir,
      env: { ...env, AO_ENGINE: "python" },
      encoding: "utf8",
    });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout) as [number, string];
  };
  const deferred: readonly (readonly [
    string,
    string,
    readonly object[],
    readonly string[],
    number,
    string?,
  ])[] = [
    [
      "F2 unverified full prior PR before plan",
      "acme/other#12",
      [impl("acme-other#12", oth, c0, c1), ...plan],
      ["--full"],
      0,
      "current=same shadow=unresolved",
    ],
    [
      "F4a #012 prior+plan",
      "acme/widget#012",
      [impl("acme-widget#012", lead, c0, c1), ...plan],
      [],
      3,
    ],
    [
      "F4b #abc prior+plan",
      "acme/widget#abc",
      [impl("acme-widget#abc", alpha, c0, c1), ...plan],
      [],
      3,
    ],
    ["F5a padded cap", " acme/widget#12 ", [cap], [], 3],
    ["F5b padded plan", " acme/widget#12 ", plan, [], 0],
    ["F5c padded alt impl", " acme/widget#12 ", [impl("acme/widget#12", gh, c1, c3)], [], 0],
    ["F6 hash plan", "#", plan, [], 0],
  ];
  for (const [label, ref, seed, extra, pyCode, needle] of deferred) {
    const path = seeded(seed);
    const before = readFileSync(path, "utf8");
    const res = runScopeCommand(makeArgv(ref, path, extra), { cwd: dir, env: noPy });
    assert.equal(res.status, "defer", `${label}: ${JSON.stringify(res)}`);
    assert.equal(readFileSync(path, "utf8"), before, label);
    const [code, out] = pyAt(makeArgv(ref, path, extra));
    assert.equal(code, pyCode, label);
    if (needle !== undefined) assert.ok(out.includes(needle), `${label}: ${out}`);
  }
  const matched: readonly (readonly [
    string,
    string,
    readonly object[],
    readonly string[],
    string?,
  ])[] = [
    [
      "F1 gitlab prior range",
      "team/example#7",
      [impl("team-example#7", gl, c0, c1)],
      [],
      "current=same shadow=unresolved",
    ],
    ["F3a gitlab full empty", "team/example#7", [], ["--full"], "unresolved input; candidates:"],
    [
      "F3c unverified full prior range",
      "acme/other#12",
      [impl("acme-other#12", oth, c0, c1)],
      ["--full"],
      "current=same shadow=unresolved",
    ],
    [
      "F3b #12 full empty candidate order",
      "#12",
      [],
      ["--full"],
      "merge_requests/12, https://forge.example/team/example/-/issues/12",
    ],
    ["extra PR-5 same-range repeat", "PR-5", [impl("PR-5", pr5, c1, c3)], ["--full"]],
    ["extra PR-5 full prior range", "PR-5", [impl("PR-5", pr5, c0, c1)], ["--full"]],
    [
      "extra acme/other#12 same-range repeat",
      "acme/other#12",
      [impl("acme-other#12", oth, c1, c3)],
      ["--full"],
      "advisory: acme/other#12 (scope) current=same shadow=unresolved\n",
    ],
  ];
  for (const [label, ref, seed, extra, needle] of matched) {
    const path = seeded(seed);
    const before = seed.map((r) => `${JSON.stringify(r)}\n`).join("");
    const res = runScopeCommand(makeArgv(ref, path, extra), { cwd: dir, env: noPy });
    assert.equal(res.status, "handled", `${label}: ${JSON.stringify(res)}`);
    if (needle !== undefined) assert.ok(res.stdout.includes(needle), `${label}: ${res.stdout}`);
    const written = rows(path).slice(seed.length);
    writeFileSync(path, before);
    assert.deepEqual([res.exitCode, res.stdout], pyAt(makeArgv(ref, path, extra)), label);
    assert.deepEqual(stable(written), stable(rows(path).slice(seed.length)), label);
  }
});

void test("r2 findings G2 and G3: unverified repeat+plan and PR-space repeat defer to Python", () => {
  const noPy = { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const makeArgv = (ref: string, path: string) => [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--ledger",
    path,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    "claude:claude-opus-5-5@high",
    "--full",
  ];
  const unvId = (claim: string, itemId: string, itemKind = "unknown") => ({
    version: 1,
    kind: "unverified",
    item_kind: itemKind,
    item_id: itemId,
    claim,
  });
  const impl = (ref: string, id: object) => ({
    ...receipt(ref, id),
    role: "implementer",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    family: "anthropic",
    ts: "2026-12-01T00:00:00+00:00",
  });
  // G2: repeating an unverified ref on the same range with a local topic plan defers (Python exits 0).
  const g2Cases: readonly (readonly [string, string, string, string, boolean])[] = [
    ["acme/other#12", "acme-other#12", "acme/other", "12", false],
    ["acme/other#12", "acme-other#12", "acme/other", "12", true],
    ["x#1", "x#1", "x", "1", false],
    ["other.example/a/b#9", "other.example-a-b#9", "other.example/a/b", "9", false],
    ["Team/Example#7", "Team-Example#7", "Team/Example", "7", false],
  ];
  for (const [ref, stored, claim, itemId, planFirst] of g2Cases) {
    const row = impl(stored, unvId(claim, itemId));
    const seed = planFirst ? [...planned, row] : [row, ...planned];
    const path = seeded(seed);
    const before = readFileSync(path, "utf8");
    const res = runScopeCommand(makeArgv(ref, path), { cwd: repo, env: noPy });
    assert.equal(res.status, "defer", `${ref} planFirst=${String(planFirst)}`);
    assert.equal(readFileSync(path, "utf8"), before, ref);
    const [pyCode, pyOut] = python(makeArgv(ref, path)) as [number, string];
    assert.equal(pyCode, planFirst ? 3 : 0, `${ref} planFirst=${String(planFirst)}: ${pyOut}`);
    assert.equal(readFileSync(path, "utf8"), before, ref);
  }
  // G3: repeating --full --ref "PR 3" against stored PR-3 defers (Python prints second advisory + shadow).
  const pr3First = seeded([]);
  const firstRes = runScopeCommand(makeArgv("PR 3", pr3First), { cwd: repo, env: noPy });
  assert.equal(firstRes.status, "handled");
  assert.equal(firstRes.exitCode, 0);
  const firstWritten = rows(pr3First);
  assert.equal(firstWritten[0]?.ref, "PR-3");
  writeFileSync(pr3First, "");
  assert.deepEqual([firstRes.exitCode, firstRes.stdout], python(makeArgv("PR 3", pr3First)));
  assert.deepEqual(stable(firstWritten), stable(rows(pr3First)));

  const pr3Before = readFileSync(pr3First, "utf8");
  const repeatRes = runScopeCommand(makeArgv("PR 3", pr3First), { cwd: repo, env: noPy });
  assert.equal(repeatRes.status, "defer");
  assert.equal(readFileSync(pr3First, "utf8"), pr3Before);
  const [pyCode, pyOut] = python(makeArgv("PR 3", pr3First)) as [number, string];
  assert.equal(pyCode, 0, pyOut);
  assert.ok(pyOut.includes("current=same shadow=unresolved"), pyOut);
});
