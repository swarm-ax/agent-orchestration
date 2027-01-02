// Case table and Python differential for native `scope --ref <URL>` and stored flattened labels.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { admitCommand } from "../../rpc-batch.ts";
import { tree } from "../../slice-router/host-shape/tree.ts";
import { parseGate, parseLandCheck, parseScope } from "../shared/namespace.ts";
import { runScopeCommand } from "./scope-cli.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");
const cli = join(root, "engine/src/cli.ts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-ref-url-"));
after(() => rmSync(box, { recursive: true, force: true }));

const home = join(box, "home");
const assets = join(box, "assets.yaml");
mkdirSync(home);
writeFileSync(assets, "");
const gitEnv = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const baseEnv: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  TMPDIR: box,
  XDG_STATE_HOME: join(home, "state"),
  LC_ALL: "C.UTF-8",
  NO_COLOR: "1",
  PYTHONDONTWRITEBYTECODE: "1",
  AO_NO_DAEMON: "1",
  AO_NATIVE: "0",
  AO_HOST_ID: "fixture",
  ...gitEnv,
};

type Repo = { dir: string; base: string; head: string };
function makeRepo(name: string, remote: string): Repo {
  const dir = join(box, name);
  mkdirSync(dir);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: baseEnv, encoding: "utf8" }).trim();
  git("-c", "maintenance.auto=false", "-c", "gc.auto=0", "init", "-q", "-b", "main", "--template=");
  git("config", "--local", "maintenance.auto", "false");
  git("config", "--local", "gc.auto", "0");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "head");
  const head = git("rev-parse", "HEAD");
  git("remote", "add", "origin", remote);
  return { dir, base, head };
}

const gh = makeRepo("widget", "https://github.com/acme/widget.git");
const other = makeRepo("forge", "https://forge.example/team/widget.git");
const longRepo = makeRepo(
  "long-widget",
  "https://github.com/acme/widget-with-a-very-long-repository-name-here.git",
);
const issuesRepo = makeRepo(
  "issues-widget",
  "https://github.com/acme/my-issues-tool-with-a-very-long-repository-name.git",
);

let seq = 0;
function makeLedger(seed: readonly object[] = []): string {
  const path = join(box, `ledger-${String(seq++)}.jsonl`);
  writeFileSync(path, seed.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return path;
}

const HEX = "0123456789abcdef";
type Row = Record<string, unknown>;
function readRows(path: string): Row[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as Row;
      if ("idempotency_key" in row) {
        const key = String(row.idempotency_key);
        assert.equal(key.length, 32);
        for (const ch of key) assert.ok(HEX.includes(ch), key);
        delete row.idempotency_key;
      }
      return row;
    });
}

function receiptArgs(
  repo: Repo,
  refArgs: readonly string[],
  ledger: string,
  effort = "high",
  extra: readonly string[] = [],
): string[] {
  return [
    "--base",
    repo.base,
    "--head",
    repo.head,
    ...refArgs,
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    `claude:claude-opus-5-5@${effort}`,
    ...extra,
  ];
}

const PY_BATCH =
  "import contextlib,io,json,os,sys;sys.path.insert(0,sys.argv[1]);import orch;out=[]\n" +
  "for c in json.load(sys.stdin):\n" +
  ' os.chdir(c["cwd"]);o,e=io.StringIO(),io.StringIO()\n' +
  " with contextlib.redirect_stdout(o),contextlib.redirect_stderr(e):\n" +
  '  try:k=orch.main(["scope",*c["args"]])\n' +
  "  except SystemExit as x:k=x.code if isinstance(x.code,int) else 1\n" +
  ' out.append({"exitCode":k,"stdout":o.getvalue(),"stderr":e.getvalue()})\n' +
  "json.dump(out,sys.stdout)\n";

type RunOut = { exitCode: number | null; stdout: string; stderr: string };
function runPythonBatch(cases: readonly { cwd: string; args: readonly string[] }[]): RunOut[] {
  const res = spawnSync("python3", ["-c", PY_BATCH, scripts], {
    input: JSON.stringify(cases),
    cwd: box,
    env: { ...baseEnv, AO_ENGINE: "python" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as RunOut[];
}

function runCli(cwd: string, args: readonly string[], allowPython: boolean): RunOut {
  const res = spawnSync(process.execPath, [cli, "scope", ...args], {
    cwd,
    env: { ...baseEnv, AO_ENGINE: "ts", AO_ALLOW_PYTHON: allowPython ? "1" : "0" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(res.error);
  return { exitCode: res.status, stdout: res.stdout, stderr: res.stderr };
}

const runDirect = (cwd: string, args: readonly string[]) =>
  runScopeCommand(args, { cwd, env: { ...baseEnv, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }, home });

const PR_URL = "https://github.com/acme/widget/pull/42";
const ISSUE_URL = "https://github.com/acme/widget/issues/42";
const MIXED_URL = "https://github.com/Acme/Widget/pull/42";
const OTHER_URL = "https://forge.example/team/widget/pull/42";
const OTHER_ISSUE = "https://forge.example/team/widget/issues/42";
const LONG_URL = "https://github.com/acme/widget-with-a-very-long-repository-name-here/pull/1234";
const ISSUES_LONG =
  "https://github.com/acme/my-issues-tool-with-a-very-long-repository-name/pull/1234";
const FLAT_REF = "https:-github.com-acme-widget-pull-42";

type NativeCase = readonly [
  string,
  Repo,
  readonly string[],
  string,
  string,
  boolean?,
  (readonly string[])?,
];

const NATIVE_CASES: readonly NativeCase[] = [
  ["clean PR URL", gh, ["--ref", PR_URL], FLAT_REF, "pr", true],
  ["issue URL", gh, ["--ref", ISSUE_URL], "https:-github.com-acme-widget-issues-42", "issue", true],
  ["mixed-case PR", gh, ["--ref", MIXED_URL], "https:-github.com-Acme-Widget-pull-42", "pr"],
  ["clean PR --full", gh, ["--ref", PR_URL], FLAT_REF, "pr", false, ["--full"]],
  ["--ref=URL PR", gh, [`--ref=${PR_URL}`], FLAT_REF, "pr", true],
  [
    "--ref=URL issue",
    gh,
    [`--ref=${ISSUE_URL}`],
    "https:-github.com-acme-widget-issues-42",
    "issue",
  ],
  [
    "repeat clean",
    gh,
    ["--ref", "https://github.com/acme/widget/pull/1", "--ref", PR_URL],
    FLAT_REF,
    "pr",
    true,
  ],
  ["repeat plain->url", gh, ["--ref", "topic", "--ref", PR_URL], FLAT_REF, "pr"],
  ["repeat url->plain", gh, ["--ref", PR_URL, "--ref", "topic"], "topic", "local"],
  [
    "other host PR",
    other,
    ["--ref", OTHER_URL],
    "https:-forge.example-team-widget-pull-42",
    "pr",
    true,
  ],
  [
    "other host issue",
    other,
    ["--ref", OTHER_ISSUE],
    "https:-forge.example-team-widget-issues-42",
    "issue",
  ],
  [
    "other host unv",
    gh,
    ["--ref", OTHER_URL],
    "https:-forge.example-team-widget-pull-42",
    "unverified",
  ],
  [
    "long 64-char PR",
    longRepo,
    ["--ref", LONG_URL],
    "https:-github.com-acme-widget-with-a-very-long-repository-name-h",
    "pr",
  ],
  ["flattened label", gh, ["--ref", FLAT_REF], FLAT_REF, "unverified", true],
];

void test("native case table matches Python byte for byte on direct, native, and combined paths", () => {
  const pyLedgers = NATIVE_CASES.map(() => makeLedger());
  const pyResults = runPythonBatch(
    NATIVE_CASES.map(([, repo, refArgs, , , , extra], i) => ({
      cwd: repo.dir,
      args: receiptArgs(repo, refArgs, pyLedgers[i] ?? "", "high", extra),
    })),
  );
  for (const [
    i,
    [label, repo, refArgs, expectedRef, expectedKind, checkCli, extra],
  ] of NATIVE_CASES.entries()) {
    const py = pyResults[i];
    assert.ok(py !== undefined, label);
    const pyRows = readRows(pyLedgers[i] ?? "");
    assert.equal(py.exitCode, 0, `${label}: ${py.stderr}`);
    assert.equal(py.stderr, "", label);
    assert.equal(pyRows.length, 1, label);
    const first = pyRows[0];
    assert.ok(first !== undefined, label);
    assert.equal(first.ref, expectedRef, label);
    assert.equal((first.ref_identity as Row | undefined)?.kind, expectedKind, label);

    const directLedger = makeLedger();
    assert.deepEqual(
      runDirect(repo.dir, receiptArgs(repo, refArgs, directLedger, "high", extra)),
      { status: "handled", ...py },
      label,
    );
    assert.deepEqual(readRows(directLedger), pyRows, label);

    if (checkCli === true) {
      for (const allowPython of [false, true]) {
        const cliLedger = makeLedger();
        const got = runCli(
          repo.dir,
          receiptArgs(repo, refArgs, cliLedger, "high", extra),
          allowPython,
        );
        assert.deepEqual(got, py, `${label} allowPython=${String(allowPython)}`);
        assert.deepEqual(
          readRows(cliLedger),
          pyRows,
          `${label} allowPython=${String(allowPython)}`,
        );
      }
    }
  }
});

const ADV = "advisory: removed URL credentials or forge query/fragment from --ref";
const CRED = "https://user:fixture-secret@github.com/acme/widget/pull/42";
type DeferCase = readonly [
  label: string,
  refArgs: readonly string[],
  cli?: boolean,
  stderr?: string,
];
const DEFER_CASES: readonly DeferCase[] = [
  ["trailing slash", ["--ref", `${PR_URL}/`], true],
  ["sub-path", ["--ref", `${PR_URL}/files`]],
  ["query", ["--ref", `${PR_URL}?w=1`], true, ADV],
  ["fragment", ["--ref", `${PR_URL}#discussion_r1`], true, ADV],
  ["credentials", ["--ref", CRED], true, ADV],
  ["--ref=credentials", [`--ref=${CRED}`], false, ADV],
  ["default port", ["--ref", "https://github.com:443/acme/widget/pull/42"], true],
  ["custom port", ["--ref", "https://forge.example:8443/acme/widget/pull/42"]],
  ["non-forge URL", ["--ref", "https://example.com/docs/page"], true],
  ["http scheme", ["--ref", "http://github.com/acme/widget/pull/42"]],
  ["uppercase scheme", ["--ref", "HTTPS://github.com/acme/widget/pull/42"]],
  ["uppercase host", ["--ref", "https://GitHub.com/acme/widget/pull/42"]],
  ["dot-git suffix", ["--ref", "https://github.com/acme/widget.git/pull/42"]],
  ["dot segment", ["--ref", "https://github.com/acme/./widget/pull/42"]],
  ["route word in path", ["--ref", "https://github.com/issues/widget/pull/42"]],
  ["leading zero item", ["--ref", "https://github.com/acme/widget/pull/042"]],
  ["uppercase route", ["--ref", "https://github.com/acme/widget/PULL/42"]],
  ["ipv4 numeric host", ["--ref", "https://127.0.0.1/acme/widget/pull/42"], true],
  ["dotted numeric host", ["--ref", "https://999.999.999.999/acme/widget/pull/42"]],
  ["numeric tld", ["--ref", "https://forge.123/acme/widget/pull/42"]],
  ["64-char dns label", ["--ref", `https://${"a".repeat(64)}.com/acme/widget/pull/42`]],
  ["65-char dns label", ["--ref", `https://${"a".repeat(65)}.com/acme/widget/pull/42`], true],
  [
    "254-char hostname",
    [
      "--ref",
      `https://${"a".repeat(62)}.${"b".repeat(62)}.${"c".repeat(62)}.${"d".repeat(61)}.com/acme/widget/pull/42`,
    ],
  ],
  [
    "repeat query",
    ["--ref", "https://github.com/acme/widget/pull/1?w=1", "--ref", PR_URL],
    true,
    ADV,
  ],
  ["repeat creds", ["--ref", CRED, "--ref", PR_URL], false, ADV],
  ["repeat non-forge", ["--ref", "https://example.com/docs/page", "--ref", PR_URL]],
];

void test("unusual URLs defer natively before side effects and match Python on combined path", () => {
  const pyLedgers = DEFER_CASES.map(() => makeLedger());
  const pyResults = runPythonBatch(
    DEFER_CASES.map(([, refArgs], i) => ({
      cwd: gh.dir,
      args: receiptArgs(gh, refArgs, pyLedgers[i] ?? ""),
    })),
  );
  for (const [i, [label, refArgs, checkCli, expectedStderr]] of DEFER_CASES.entries()) {
    const py = pyResults[i];
    assert.ok(py !== undefined, label);
    if (expectedStderr !== undefined)
      assert.ok(py.stderr.includes(expectedStderr), `${label}: ${py.stderr}`);
    const nativeLedger = makeLedger();
    const before = tree(box);
    assert.deepEqual(
      runDirect(gh.dir, receiptArgs(gh, refArgs, nativeLedger)),
      { status: "defer", reason: "--ref URL needs argparse" },
      label,
    );
    assert.deepEqual(tree(box), before, label);

    if (checkCli === true) {
      const nativeCli = runCli(gh.dir, receiptArgs(gh, refArgs, nativeLedger), false);
      assert.equal(nativeCli.exitCode, 1, label);
      assert.ok(nativeCli.stderr.includes("--ref URL needs argparse"), nativeCli.stderr);
      assert.ok(nativeCli.stderr.includes("this orch scope call is not ported"), nativeCli.stderr);
      assert.ok(!nativeCli.stderr.includes("fixture-secret"), nativeCli.stderr);
      assert.deepEqual(tree(box), before, label);

      const combinedLedger = makeLedger();
      assert.deepEqual(runCli(gh.dir, receiptArgs(gh, refArgs, combinedLedger), true), py, label);
      assert.deepEqual(readRows(combinedLedger), readRows(pyLedgers[i] ?? ""), label);
    }
  }
});

const implRow = (ref: string, ref_identity: object) => ({
  event: "implementation",
  repo: "widget",
  ref,
  base: gh.base,
  head: gh.head,
  ref_identity,
});

void test("stored flattened label on non-empty ledger defers cleanly and matches Python on combined path", () => {
  const seed = [
    {
      ...implRow("https:-github.com-acme-widget-pull-9", {
        version: 1,
        authority: "github.com",
        repo_path: "acme/widget",
        kind: "pr",
        item_id: "9",
        proof: { fetch: "github.com/acme/widget", route: "pull" },
      }),
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      family: "anthropic",
      ts: "2026-12-01T00:00:00+00:00",
    },
  ];
  const pyLedger = makeLedger(seed);
  const [py] = runPythonBatch([
    { cwd: gh.dir, args: receiptArgs(gh, ["--ref", FLAT_REF], pyLedger) },
  ]);
  assert.equal(py?.exitCode, 0, py?.stderr);
  assert.equal(readRows(pyLedger).length, 2);

  const nativeLedger = makeLedger(seed);
  const before = tree(box);
  const nativeCli = runCli(gh.dir, receiptArgs(gh, ["--ref", FLAT_REF], nativeLedger), false);
  assert.equal(nativeCli.exitCode, 1, nativeCli.stderr);
  assert.ok(nativeCli.stderr.includes("scope receipt identity"), nativeCli.stderr);
  assert.ok(nativeCli.stderr.includes("this orch scope call is not ported"), nativeCli.stderr);
  assert.deepEqual(tree(box), before);

  const combinedLedger = makeLedger(seed);
  assert.deepEqual(runCli(gh.dir, receiptArgs(gh, ["--ref", FLAT_REF], combinedLedger), true), py);
  assert.deepEqual(readRows(combinedLedger), readRows(pyLedger));
});

void test("verified PR, issue, mixed-case, other-host, and long URLs handle repeat and conflict natively", () => {
  const pairs: readonly (readonly [string, Repo, string])[] = [
    ["clean PR URL", gh, PR_URL],
    ["issue URL", gh, ISSUE_URL],
    ["mixed-case GitHub PR URL", gh, MIXED_URL],
    ["other host verified", other, OTHER_URL],
    ["long 64-char PR URL", longRepo, LONG_URL],
  ];
  for (const [label, repo, url] of pairs) {
    const pyLedger = makeLedger();
    const [pyFirst, pyRepeat, pyConflict] = runPythonBatch([
      { cwd: repo.dir, args: receiptArgs(repo, ["--ref", url], pyLedger, "high") },
      { cwd: repo.dir, args: receiptArgs(repo, ["--ref", url], pyLedger, "high") },
      { cwd: repo.dir, args: receiptArgs(repo, ["--ref", url], pyLedger, "low") },
    ]);
    assert.ok(pyFirst && pyRepeat && pyConflict, label);
    const tsLedger = makeLedger();
    const call = (effort: string) =>
      runDirect(repo.dir, receiptArgs(repo, ["--ref", url], tsLedger, effort));
    assert.deepEqual(call("high"), { status: "handled", ...pyFirst }, `${label} first`);
    assert.deepEqual(call("high"), { status: "handled", ...pyRepeat }, `${label} repeat`);
    assert.deepEqual(call("low"), { status: "handled", ...pyConflict }, `${label} conflict`);
    assert.deepEqual(readRows(tsLedger), readRows(pyLedger), `${label} rows`);
  }
});

void test("plan-overlap, cross-spelling, unverified repeat, and truncated route-word repo match or defer", () => {
  const local = { version: 1, kind: "local", namespace: "widget", local_id: "topic" };
  const planLedger = makeLedger([
    implRow("topic", local),
    { ...implRow("topic", local), event: "review-round", result: "clean" },
  ]);
  const [pyHold] = runPythonBatch([
    { cwd: gh.dir, args: receiptArgs(gh, ["--ref", PR_URL], planLedger) },
  ]);
  assert.ok(pyHold !== undefined);
  assert.deepEqual(runDirect(gh.dir, receiptArgs(gh, ["--ref", PR_URL], planLedger)), {
    status: "handled",
    ...pyHold,
  });

  const pyUnv = makeLedger();
  const [, pyUnvRepeat] = runPythonBatch([
    { cwd: gh.dir, args: receiptArgs(gh, ["--ref", OTHER_URL], pyUnv) },
    { cwd: gh.dir, args: receiptArgs(gh, ["--ref", OTHER_URL], pyUnv) },
  ]);
  assert.equal(
    pyUnvRepeat?.stdout.includes(
      "advisory: forge.example/team/widget#42 (scope) current=same shadow=unresolved",
    ),
    true,
  );
  const tsUnv = makeLedger();
  const idDefer = { status: "defer", reason: "scope receipt identity" } as const;
  assert.equal(runDirect(gh.dir, receiptArgs(gh, ["--ref", OTHER_URL], tsUnv)).status, "handled");
  assert.deepEqual(runDirect(gh.dir, receiptArgs(gh, ["--ref", OTHER_URL], tsUnv)), idDefer);
  assert.deepEqual(runCli(gh.dir, receiptArgs(gh, ["--ref", OTHER_URL], tsUnv), true), pyUnvRepeat);

  const issuesLedger = makeLedger();
  const issuesArgs = receiptArgs(issuesRepo, ["--ref", ISSUES_LONG], issuesLedger);
  assert.equal(runDirect(issuesRepo.dir, issuesArgs).status, "handled");
  assert.deepEqual(runDirect(issuesRepo.dir, issuesArgs), idDefer);

  const crossSeed = [
    implRow("github.com/acme/widget#42", {
      version: 1,
      authority: "github.com",
      repo_path: "acme/widget",
      kind: "pr",
      item_id: "42",
      proof: { fetch: "github.com/acme/widget" },
    }),
  ];
  const pyCrossLedger = makeLedger(crossSeed);
  const [pyCross] = runPythonBatch([
    { cwd: gh.dir, args: receiptArgs(gh, ["--ref", PR_URL], pyCrossLedger) },
  ]);
  assert.ok(pyCross !== undefined);
  const crossLedger = makeLedger(crossSeed);
  assert.deepEqual(runDirect(gh.dir, receiptArgs(gh, ["--ref", PR_URL], crossLedger)), {
    status: "handled",
    ...pyCross,
  });

  const unvLedger = makeLedger([
    implRow("https:-github.com-acme-other-pull-42", {
      version: 1,
      kind: "unverified",
      item_kind: "unknown",
      item_id: "",
      claim: "",
    }),
  ]);
  assert.deepEqual(runDirect(gh.dir, receiptArgs(gh, ["--ref", PR_URL], unvLedger)), idDefer);
});

void test("other commands and RPC admission keep clean boundaries", () => {
  const maxLabel = `https://${"a".repeat(63)}.com/acme/widget/pull/42`;
  const maxHost = `https://${"a".repeat(62)}.${"b".repeat(62)}.${"c".repeat(62)}.${"d".repeat(60)}.com/acme/widget/pull/42`;
  assert.equal(
    parseScope(["scope", "--base", "main", "--ref", PR_URL], { cwd: gh.dir, home }).status,
    "ok",
  );
  assert.equal(
    parseScope(["scope", "--base", "main", "--ref", maxLabel], { cwd: gh.dir, home }).status,
    "ok",
  );
  assert.equal(
    parseScope(["scope", "--base", "main", "--ref", maxHost], { cwd: gh.dir, home }).status,
    "ok",
  );
  assert.equal(
    parseLandCheck(["land-check", "--ref", PR_URL, "--risk", "low"], { cwd: gh.dir, home }).status,
    "defer",
  );
  assert.equal(
    parseGate("select", ["select", "--available", "a:b", "--ref", PR_URL], { cwd: gh.dir, home })
      .status,
    "defer",
  );
  assert.equal(
    parseGate("dispatch-check", ["dispatch-check", "--ref", PR_URL, "--expected", "a:b@low"], {
      cwd: gh.dir,
      home,
    }).status,
    "defer",
  );
  const deferToken = Symbol("defer");
  const caller = { cwd: gh.dir, env: baseEnv };
  assert.equal(
    admitCommand("scope", ["--base", "main", "--ref", PR_URL], 1, caller, deferToken),
    false,
  );
  assert.equal(
    admitCommand("scope", ["--base", "main", "--ref", FLAT_REF], 1, caller, deferToken),
    false,
  );
  assert.equal(
    admitCommand(
      "scope",
      ["--base", "main", "--ref", "https://example.com/docs"],
      1,
      caller,
      deferToken,
    ),
    deferToken,
  );
});
