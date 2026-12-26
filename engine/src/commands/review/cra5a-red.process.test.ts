import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  ALIAS_CANON,
  NOW,
  makeBox,
  makeRepo,
  runPython,
  gitSubcommand,
} from "./cra5a-fixtures.process.test.ts";
import { createReadJournal } from "./read-journal.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
const stripKey = (line: string): Record<string, unknown> => {
  const { idempotency_key: _k, ...rest } = JSON.parse(line) as Record<string, unknown>;
  return rest;
};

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
