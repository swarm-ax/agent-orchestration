import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { symlinkSync } from "node:fs";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";

import { watchPlainGit } from "./git-watch.ts";
import { createReadJournal } from "./read-journal.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const SCRIPTS = join(ROOT, "skills/agent-orchestration/scripts");
const NOW = "2026-12-26T10:00:00Z";
const BASE_PATH = process.env.PATH ?? "/usr/bin:/bin";
const BASE_ENV: Record<string, string> = {
  PATH: BASE_PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
};
const COMMIT_ENV: Record<string, string> = {
  ...BASE_ENV,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const PY_ORACLE = `
import contextlib, io, json, os, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS)})
import orch
import uuid
uuid.uuid4 = lambda: uuid.UUID("00000000-0000-4000-8000-000000000000")
req = json.loads(sys.stdin.read())
os.chdir(req["cwd"])
os.environ.update(req["env"])
out, err = io.StringIO(), io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    try: rc = orch.main(req["argv"])
    except SystemExit as e: rc = e.code if isinstance(e.code, int) else 1
sys.stdout.write(json.dumps({"rc": rc, "stdout": out.getvalue()}))
`;

const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-cra5a-red-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

function gitSubcommand(line: string): string {
  const parts = line.trim().split(" ");
  let i = 0;
  while (i < parts.length) {
    const p = parts[i] ?? "";
    if (p === "-c" || p === "-C") i += 2;
    else if (p.startsWith("--no-") || p.startsWith("--git-dir=") || p.startsWith("--work-tree="))
      i += 1;
    else return parts.slice(i).join(" ");
  }
  return "";
}

let repoSeq = 0;
function makeRepo(opts?: { remote?: string; extraRemotes?: readonly [string, string][] }) {
  const cwd = join(TEMP, `repo-${repoSeq++}`);
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", opts?.remote ?? "https://github.com/acme/widget.git");
  for (const [n, u] of opts?.extraRemotes ?? []) git("remote", "add", n, u);
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: widget\n");
  writeFileSync(join(cwd, "a.txt"), "1\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "a.txt"), "2\n");
  git("add", ".");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  return { cwd, base, head, git };
}

let boxSeq = 0;
function makeBox(assetsBuf: string | Buffer = "", ledgerBuf: string | Buffer = "") {
  const box = join(TEMP, `box-${boxSeq++}`);
  const home = join(box, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const binDir = join(box, "spy-bin");
  const logFile = join(box, "git.log");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logFile, "");
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  const wrapper = join(binDir, "git");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(logFile)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const assets = join(cfg, "assets.yaml");
  const [pyLedger, tsLedger] = [join(cfg, "py.jsonl"), join(cfg, "ts.jsonl")];
  writeFileSync(assets, assetsBuf);
  writeFileSync(pyLedger, ledgerBuf);
  writeFileSync(tsLedger, ledgerBuf);
  const env: Record<string, string> = {
    ...BASE_ENV,
    PATH: `${binDir}:${BASE_PATH}`,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "host-cra5a",
    AO_LEDGER_INDEX: "0",
    AO_NO_DAEMON: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const gitCalls = () =>
    readFileSync(logFile, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  return { box, env, assets, pyLedger, tsLedger, gitCalls };
}

function runPython(cwd: string, argv: readonly string[], env: Record<string, string>) {
  const py = spawnSync("python3", ["-B", "-c", PY_ORACLE], {
    input: JSON.stringify({ cwd, argv: ["review-round", ...argv], env }),
    encoding: "utf8",
    timeout: 30_000,
    env: { ...env, PATH: BASE_PATH },
  });
  assert.equal(py.status, 0, py.stderr);
  return JSON.parse(py.stdout) as { rc: number; stdout: string };
}

const stripKey = (line: string): Record<string, unknown> => {
  const { idempotency_key: _k, ...rest } = JSON.parse(line) as Record<string, unknown>;
  return rest;
};

const ALIAS_CANON = "preferences:\n  ledger:\n    repo_aliases:\n      widget: canon\n";

// ID1: cross-project conflict (canonical forge ref) defers; same-project control passes byte-for-byte
void test("ID1: cross-project forge conflict defers without write", () => {
  const { cwd } = makeRepo();
  const { env, assets, pyLedger, tsLedger } = makeBox(ALIAS_CANON);
  const seed = [
    "--ref",
    "github.com/acme/widget#42",
    "--repo",
    "other",
    "--self",
    "--run-id",
    "old",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
  ];
  runPython(cwd, [...seed, "--ledger", pyLedger], env);
  runPython(cwd, [...seed, "--ledger", tsLedger], env);
  const before = readFileSync(tsLedger, "utf8");
  const repeat = [
    "--ref",
    "github.com/acme/widget#42",
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
  ];
  const py = runPython(cwd, [...repeat, "--ledger", pyLedger], env);
  assert.equal(py.rc, 3);
  const cli = runReviewRoundCommand([...repeat, "--ledger", tsLedger], {
    cwd,
    env,
    home: env.HOME,
  });
  assert.equal(cli.status, "defer", `expected defer on ID1, got ${JSON.stringify(cli)}`);
  assert.equal(readFileSync(tsLedger, "utf8"), before);
});

// ID2: mixed spelling in same project defers (0 lost rounds, no ref_shadow divergence)
void test("ID2: mixed spelling (URL vs canonical #N) in same project defers", () => {
  const { cwd } = makeRepo();
  const seedRow = JSON.stringify({
    event: "review-round",
    repo: "canon",
    ref: "github.com/acme/widget#42",
    run_id: "r0",
    result: "findings",
    ref_identity: {
      version: 1,
      authority: "github.com",
      repo_path: "acme/widget",
      kind: "pr",
      item_id: "42",
      proof: { fetch: "github.com/acme/widget" },
    },
    ts: "2026-12-26T09:00:00Z",
  });
  const { env, assets, tsLedger } = makeBox(ALIAS_CANON, `${seedRow}\n`);
  const before = readFileSync(tsLedger, "utf8");
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "https://github.com/acme/widget/pull/42",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "defer", `expected defer on ID2, got ${JSON.stringify(cli)}`);
  assert.equal(readFileSync(tsLedger, "utf8"), before);
});

// ID3: non-empty / scalar repo_transfers defers with 0 git spawns; empty {} passes
void test("ID3: non-empty repo_transfers defers with zero git spawns", () => {
  const { cwd } = makeRepo();
  for (const body of [
    "preferences:\n  review:\n    repo_transfers:\n      old-p: widget\n",
    "preferences:\n  review:\n    repo_transfers: old-p\n",
  ]) {
    const { env, assets, tsLedger, gitCalls } = makeBox(body);
    const cli = runReviewRoundCommand(
      [
        "--ref",
        "github.com/acme/widget#42",
        "--self",
        "--run-id",
        "r1",
        "--now",
        NOW,
        "--repo-dir",
        cwd,
        "--assets",
        assets,
        "--ledger",
        tsLedger,
      ],
      { cwd, env, home: env.HOME },
    );
    assert.equal(cli.status, "defer", `expected defer on ID3, got ${JSON.stringify(cli)}`);
    assert.deepEqual(gitCalls(), [], `expected 0 git spawns, got ${gitCalls().join(" | ")}`);
  }
});

// ID4: atomic renameSync replacement of assets.yaml detected by read-journal verify()
void test("ID4: read-journal detects atomic renameSync replacement of assets.yaml", () => {
  const { box, assets } = makeBox(ALIAS_CANON);
  const journal = createReadJournal();
  const read = journal.readFile(assets);
  assert.equal(read.kind, "file");
  const next = join(box, "assets-next.yaml");
  writeFileSync(next, "preferences:\n  ledger:\n    repo_aliases:\n      widget: newname\n");
  renameSync(next, assets);
  assert.equal(journal.verify(), false);
});

// ID5: early defers with 0 git spawns (--now ms, post_cap_fix_review: once, 0xE9 ledger, --dirty)
void test("ID5: early defer cases run zero git spawns", () => {
  const { cwd } = makeRepo();
  const badLedger = Buffer.concat([
    Buffer.from('{"x":"'),
    Buffer.from([0xe9]),
    Buffer.from('"}\n'),
  ]);
  const cases: readonly (readonly [string, readonly string[], string | Buffer, string | Buffer])[] =
    [
      [
        "now-ms",
        [
          "--ref",
          "github.com/acme/widget#42",
          "--self",
          "--run-id",
          "r1",
          "--now",
          "2026-12-26T10:00:00.123Z",
          "--repo-dir",
          cwd,
        ],
        "",
        "",
      ],
      [
        "once-ordinary",
        [
          "--ref",
          "github.com/acme/widget#42",
          "--self",
          "--run-id",
          "r1",
          "--now",
          NOW,
          "--repo-dir",
          cwd,
        ],
        "preferences:\n  review:\n    post_cap_fix_review: once\n",
        "",
      ],
      [
        "once-cap",
        ["--ref", "github.com/acme/widget#42", "--cap", "--now", NOW, "--repo-dir", cwd],
        "preferences:\n  review:\n    post_cap_fix_review: once\n",
        "",
      ],
      [
        "bad-ledger-local",
        ["--ref", "feat-x", "--self", "--run-id", "r1", "--now", NOW, "--repo-dir", cwd],
        "",
        badLedger,
      ],
      ["dirty-no-dir", ["--ref", "feat-x", "--self", "--run-id", "r1", "--dirty"], "", ""],
    ];
  for (const [label, args, aBuf, lBuf] of cases) {
    const { env, assets, tsLedger, gitCalls } = makeBox(aBuf, lBuf);
    const cli = runReviewRoundCommand([...args, "--assets", assets, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(cli.status, "defer", `expected defer for ${label}, got ${JSON.stringify(cli)}`);
    assert.deepEqual(
      gitCalls(),
      [],
      `expected 0 git spawns for ${label}: ${gitCalls().join(" | ")}`,
    );
  }
});

// ID6: local --cap is handled matching Python (not blocked by ordinary flag list)
void test("ID6: local PR-1 --cap matches Python exit code and stdout", () => {
  const { cwd } = makeRepo();
  const { env, assets, pyLedger, tsLedger } = makeBox();
  const common = ["--ref", "PR-1", "--cap", "--repo-dir", cwd, "--now", NOW, "--assets", assets];
  const py = runPython(cwd, [...common, "--ledger", pyLedger], env);
  const cli = runReviewRoundCommand([...common, "--ledger", tsLedger], {
    cwd,
    env,
    home: env.HOME,
  });
  assert.equal(cli.status, "handled");
  assert.equal(cli.exitCode, py.rc);
  assert.equal(cli.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
});

// ID7: malformed Latin-1, double BOM, dir, FIFO without --repo-dir
void test("ID7: unusable assets defer with 0 git spawns; double BOM matches Python", () => {
  const { cwd } = makeRepo();
  for (const label of ["latin1", "dir", "fifo"] as const) {
    const { box, env, tsLedger, gitCalls } = makeBox();
    const assets = join(box, `bad-${label}`);
    if (label === "latin1") writeFileSync(assets, Buffer.from([0x23, 0x20, 0xe9, 0x0a]));
    else if (label === "dir") mkdirSync(assets);
    else assert.equal(spawnSync("mkfifo", [assets]).status, 0);
    const cli = runReviewRoundCommand(
      [
        "--ref",
        "feat-x",
        "--self",
        "--run-id",
        "r1",
        "--now",
        NOW,
        "--assets",
        assets,
        "--ledger",
        tsLedger,
      ],
      { cwd, env, home: env.HOME },
    );
    assert.equal(cli.status, "defer", `expected defer for ${label}, got ${JSON.stringify(cli)}`);
    assert.deepEqual(gitCalls(), [], `expected 0 git spawns for ${label}`);
  }
  const { env, assets, pyLedger, tsLedger } = makeBox(Buffer.from(`\ufeff\ufeff${ALIAS_CANON}`));
  const argv = [
    "--ref",
    "github.com/acme/widget#42",
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
  ];
  const py = runPython(cwd, [...argv, "--ledger", pyLedger], env);
  const cli = runReviewRoundCommand([...argv, "--ledger", tsLedger], { cwd, env, home: env.HOME });
  assert.equal(cli.status, "handled", `expected handled on double BOM, got ${JSON.stringify(cli)}`);
  assert.equal(cli.exitCode, py.rc);
  assert.deepEqual(
    stripKey(readFileSync(tsLedger, "utf8")),
    stripKey(readFileSync(pyLedger, "utf8")),
  );
});

// ID8: strict git remote count = 1 (after option stripping) on real remote URL spellings
void test("ID8: managed forge round runs 1 git remote across .git, trailing slash, case, userinfo, dup remotes", () => {
  const { cwd } = makeRepo({
    remote: "https://user:pass@GitHub.com/Acme/Widget.git/",
    extraRemotes: [["upstream", "https://github.com/acme/widget.git"]],
  });
  const { env, assets, tsLedger, gitCalls } = makeBox();
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "github.com/acme/widget#42",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "handled", `expected handled on ID8, got ${JSON.stringify(cli)}`);
  const listings = gitCalls()
    .map(gitSubcommand)
    .filter((s) => s === "remote");
  assert.equal(listings.length, 1, `expected 1 git remote listing, got ${listings.length}`);
});

// ID9: non-canonical spellings & --full numbered advisories defer
void test("ID9: non-canonical forge spellings and --full numbered refs defer", () => {
  const { cwd } = makeRepo();
  for (const [ref, extra] of [
    ["acme/widget#42", []],
    ["github.com/Acme/Widget#42", []],
    ["github.com/acme/widget.git#42", []],
    ["\ufeffgithub.com/acme/widget#42", []],
    ["other.org/acme/widget#42", []],
    ["#42", ["--full"]],
    ["PR-42", ["--full"]],
  ] as const) {
    const { env, assets, tsLedger } = makeBox();
    const cli = runReviewRoundCommand(
      [
        "--ref",
        ref,
        "--self",
        "--run-id",
        "r1",
        "--now",
        NOW,
        "--repo-dir",
        cwd,
        "--assets",
        assets,
        "--ledger",
        tsLedger,
        ...extra,
      ],
      { cwd, env, home: env.HOME },
    );
    assert.equal(cli.status, "defer", `expected defer for ${ref}, got ${JSON.stringify(cli)}`);
  }
});

// ID10: legacy #2092 unverified row (acme-Widget#7, item_id "7") vs github.com/acme/widget#7
void test("ID10: legacy #2092 row with same item_id defers", () => {
  const { cwd } = makeRepo();
  const legacy = JSON.stringify({
    event: "review-round",
    repo: "widget",
    ref: "acme-Widget#7",
    run_id: "r0",
    result: "findings",
    ref_identity: {
      version: 1,
      kind: "unverified",
      item_kind: "unknown",
      item_id: "7",
      claim: "acme/Widget",
    },
    ts: "2026-12-26T09:00:00Z",
  });
  const { env, assets, tsLedger } = makeBox("", `${legacy}\n`);
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "github.com/acme/widget#7",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "defer", `expected defer on ID10, got ${JSON.stringify(cli)}`);
});

// (a) #2104 case 1: DEFER before writing (design §1.2); pin defer reason.
void test("(a) #2104 case 1: URL ref with pending github.com/o/r#7 cap decision defers before write", () => {
  const { cwd } = makeRepo();
  const seed = JSON.stringify({
    event: "review-cap",
    repo: "widget",
    ref: "github.com/acme/widget#7",
    decision: "final-review",
    worker_run: "w1",
    ts: "2026-12-26T09:00:00Z",
  });
  const { env, assets, tsLedger } = makeBox("", `${seed}\n`);
  const before = readFileSync(tsLedger, "utf8");
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "https://github.com/acme/widget/pull/7",
      "--self",
      "--run-id",
      "r1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "defer", `expected defer on (a), got ${JSON.stringify(cli)}`);
  assert.equal(cli.reason, "--ref URL needs argparse");
  assert.equal(readFileSync(tsLedger, "utf8"), before);
});

// (b) #2104 case 2: DEFER with pinned reason, 0 git spawns, 0 writes.
void test("(b) #2104 case 2: bound final review with --run-id defers with 0 git spawns and 0 writes", () => {
  const { cwd, base, head } = makeRepo();
  const seed = JSON.stringify({
    event: "review-cap",
    repo: "widget",
    ref: "PR-7",
    decision: "final-review",
    worker_run: "w1",
    base,
    head,
    ts: "2026-12-26T09:00:00Z",
  });
  const { env, assets, tsLedger, gitCalls } = makeBox("", `${seed}\n`);
  const before = readFileSync(tsLedger, "utf8");
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "PR-7",
      "--run-id",
      "w1",
      "--result",
      "clean",
      "--evidence",
      "ev",
      "--base",
      base,
      "--head",
      head,
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "defer", `expected defer on (b), got ${JSON.stringify(cli)}`);
  assert.equal(cli.reason, "target tip requires network or unported policy");
  assert.deepEqual(gitCalls(), [], `expected 0 git spawns on (b), got ${gitCalls().join(" | ")}`);
  assert.equal(readFileSync(tsLedger, "utf8"), before);
});

// (c) #2128 (P1): deterministic concurrent ref update detected by watchPlainGit + read-journal
void test("(c) #2128: concurrent ref move in watched worktree invalidates journal verify()", () => {
  const { git } = makeRepo();
  const wt = join(TEMP, `wt-${repoSeq++}`);
  git("worktree", "add", "-b", "wt-branch", wt);
  const journal = createReadJournal();
  watchPlainGit(journal, wt, COMMIT_ENV, { mode: "refs" });
  const wtGit = (...args: string[]) =>
    assert.equal(spawnSync("git", args, { cwd: wt, env: COMMIT_ENV }).status, 0);
  writeFileSync(join(wt, "b.txt"), "new\n");
  wtGit("add", ".");
  wtGit("commit", "-m", "concurrent-move");
  assert.equal(journal.verify(), false);
  git("worktree", "remove", "--force", wt);
});

// (e) shallow and info/grafts defer with pinned reason and 0 git spawns; plain checkout matches Python
void test("(e) shallow and info/grafts defer with 0 git spawns; plain checkout matches Python", () => {
  const { cwd, base, head } = makeRepo();
  const argvBase = [
    "--ref",
    "github.com/acme/widget#42",
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
  ];
  writeFileSync(join(cwd, ".git/shallow"), `${base}\n`);
  {
    const { env, assets, tsLedger, gitCalls } = makeBox();
    const shallow = runReviewRoundCommand([...argvBase, "--assets", assets, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(shallow.status, "defer", `expected shallow defer, got ${JSON.stringify(shallow)}`);
    assert.equal(shallow.reason, "unsupported or changed Git checkout");
    assert.deepEqual(gitCalls(), [], `expected 0 git spawns on shallow: ${gitCalls().join(" | ")}`);
  }
  rmSync(join(cwd, ".git/shallow"));
  mkdirSync(join(cwd, ".git/info"), { recursive: true });
  writeFileSync(join(cwd, ".git/info/grafts"), `${head} ${base}\n`);
  {
    const { env, assets, tsLedger, gitCalls } = makeBox();
    const grafts = runReviewRoundCommand([...argvBase, "--assets", assets, "--ledger", tsLedger], {
      cwd,
      env,
      home: env.HOME,
    });
    assert.equal(grafts.status, "defer", `expected grafts defer, got ${JSON.stringify(grafts)}`);
    assert.equal(grafts.reason, "unsupported or changed Git checkout");
    assert.deepEqual(gitCalls(), [], `expected 0 git spawns on grafts: ${gitCalls().join(" | ")}`);
  }
  rmSync(join(cwd, ".git/info/grafts"));
  const { env, assets, pyLedger, tsLedger } = makeBox();
  const py = runPython(cwd, [...argvBase, "--assets", assets, "--ledger", pyLedger], env);
  const plain = runReviewRoundCommand([...argvBase, "--assets", assets, "--ledger", tsLedger], {
    cwd,
    env,
    home: env.HOME,
  });
  assert.equal(
    plain.status,
    "handled",
    `expected plain checkout handled, got ${JSON.stringify(plain)}`,
  );
  assert.equal(plain.exitCode, py.rc);
  assert.equal(plain.stdout.replaceAll(tsLedger, "<L>"), py.stdout.replaceAll(pyLedger, "<L>"));
});

// (d) #2129: pin defer with reason "post_cap_fix_review=once is not ported"
void test("(d) #2129: --resolves amendment under post_cap_fix_review: once defers (pin)", () => {
  const { cwd, base, head } = makeRepo();
  const seed = [
    JSON.stringify({
      event: "review-round",
      repo: "widget",
      ref: "PR-7",
      run_id: "rev-1",
      result: "findings",
      finding_classes: { security: 1 },
      base,
      head,
      evidence: "e1",
      ts: "2026-12-26T09:00:00Z",
    }),
    JSON.stringify({
      event: "review-round",
      repo: "widget",
      ref: "PR-7",
      run_id: "rev-2",
      result: "findings",
      finding_classes: { security: 1 },
      base,
      head,
      evidence: "e2",
      ts: "2026-12-26T09:30:00Z",
    }),
  ].join("\n");
  const { env, assets, tsLedger } = makeBox(
    "preferences:\n  review:\n    post_cap_fix_review: once\n",
    `${seed}\n`,
  );
  const before = readFileSync(tsLedger, "utf8");
  const cli = runReviewRoundCommand(
    [
      "--ref",
      "PR-7",
      "--run-id",
      "rev-2",
      "--resolves",
      "rev-1",
      "--now",
      NOW,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
    ],
    { cwd, env, home: env.HOME },
  );
  assert.equal(cli.status, "defer", `expected defer on (d), got ${JSON.stringify(cli)}`);
  assert.equal(cli.reason, "post_cap_fix_review=once is not ported");
  assert.equal(readFileSync(tsLedger, "utf8"), before);
});
const canonical = "github.com/acme/widget#42";
const prior = JSON.stringify({
  event: "review-round",
  repo: "elsewhere",
  ref: "other",
  run_id: "old",
  result: "clean",
});
function argsFor(cwd: string, ref: string, assets: string, ledger: string) {
  return [
    "--ref",
    ref,
    "--self",
    "--run-id",
    "r1",
    "--now",
    NOW,
    "--repo-dir",
    cwd,
    "--assets",
    assets,
    "--ledger",
    ledger,
  ];
}
void test("ID11a: symlink checkout preserves complete LF ledger bytes", (t) => {
  const { cwd } = makeRepo();
  const link = join(TEMP, "repo-link");
  symlinkSync(cwd, link);
  const mock = t.mock.method(crypto, "randomUUID", () => "00000000-0000-4000-8000-000000000000");
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  for (const ref of [canonical, "https://github.com/acme/widget/pull/42"]) {
    for (const seed of ["", prior + "\n"]) {
      const { env, assets, tsLedger } = makeBox(ALIAS_CANON, seed);
      const args = argsFor(link, ref, assets, tsLedger);
      const py = runPython(link, args, env);
      const expected = readFileSync(tsLedger);
      assert.equal(py.rc, 0);
      assert.ok(expected.length > seed.length);
      writeFileSync(tsLedger, seed);
      const result = runReviewRoundCommand(args, { cwd: link, env });
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, py.stdout);
      assert.deepEqual(readFileSync(tsLedger), expected);
    }
  }
});
void test("ID11b: BOM with LF holds before Git", () => {
  const { cwd } = makeRepo();
  for (const seed of ["\ufeff\n", "\ufeff" + prior + "\n"]) {
    const { env, assets, tsLedger, gitCalls } = makeBox(ALIAS_CANON, seed);
    const args = argsFor(cwd, canonical, assets, tsLedger);
    const py = runPython(cwd, args, env);
    assert.equal(py.rc, 3);
    const before = gitCalls();
    const result = runReviewRoundCommand(args, { cwd, env });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 3);
    assert.equal(result.stdout, py.stdout);
    assert.deepEqual(gitCalls(), before);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  }
});
void test("ID11c: CRLF defers before Git even with a BOM", () => {
  const { cwd } = makeRepo();
  for (const seed of ["\ufeff\r\n", prior + "\r\n"]) {
    const { env, assets, tsLedger, gitCalls } = makeBox(ALIAS_CANON, seed);
    assert.deepEqual(
      runReviewRoundCommand(argsFor(cwd, canonical, assets, tsLedger), { cwd, env }),
      { status: "defer", reason: "ledger has carriage returns" },
    );
    assert.deepEqual(gitCalls(), []);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
  }
});
