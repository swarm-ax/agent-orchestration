import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  ALIAS_CANON,
  NOW,
  pinUuid,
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
const isUnverifiedRow = (row: Record<string, unknown>): boolean => {
  const id = row.ref_identity as Record<string, unknown> | undefined;
  return id?.kind === "unverified" || id?.external === "unverified";
};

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

void test("ID2: mixed spelling (URL vs canonical #N) in same project matches Python", (t) => {
  pinUuid(t);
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
  const args = [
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
  ];
  const py = runPython(cwd, args, env);
  const expected = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, `${seedRow}\n`);
  const cli = runReviewRoundCommand(args, { cwd, env, home: env.HOME });
  assert.equal(cli.status, "handled", `expected handled on ID2, got ${JSON.stringify(cli)}`);
  assert.equal(cli.exitCode, py.rc);
  assert.equal(cli.stdout, py.stdout);
  assert.equal(readFileSync(tsLedger, "utf8"), expected);
});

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
        "bad-ledger-local",
        ["--ref", "feat-x", "--self", "--run-id", "r1", "--now", NOW, "--repo-dir", cwd],
        "",
        badLedger,
      ],
      ["dirty-cap-no-dir", ["--ref", "feat-x", "--cap", "--dirty"], "", ""],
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

void test("ID9: non-canonical forge spellings and --full numbered refs match Python", () => {
  const { cwd } = makeRepo();
  for (const [ref, extra] of [
    ["acme/widget#42", []],
    ["https://user:example@github.com/Acme/Widget/pulls/42/files?token=example", []],
    ["http://gitlab.com/acme/team/widget/-/merge_requests/42", []],
    ["https://github.com/acme/widget/issues/42", []],
    ["other.org:443/acme/widget#abc", []],
    ["widget#abc", []],
    ["./docs/plan.md", []],
    ["端末", []],
    ["", []],
    ["   ", []],
    ["a".repeat(72), []],
    ["github.com/Acme/Widget#42", []],
    ["github.com/acme/widget.git#42", []],
    ["\ufeffgithub.com/acme/widget#42", []],
    ["other.org/acme/widget#42", []],
    ["#42", ["--full"]],
    ["PR-42", ["--full"]],
  ] as const) {
    const { env, assets, tsLedger } = makeBox();
    const args = [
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
    ];
    const py = runPython(cwd, args, env);
    const row = stripKey(readFileSync(tsLedger, "utf8"));
    writeFileSync(tsLedger, "");
    const cli = runReviewRoundCommand(args, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
    assert.equal(cli.status, "handled", JSON.stringify(cli));
    if (py.rc === 0 && isUnverifiedRow(row)) {
      // #3391: unverified refs hold with exit 3 and zero writes rather than appending an unverified row.
      assert.equal(cli.exitCode, 3);
      assert.equal(cli.stderr, "");
      assert.ok(cli.stdout.startsWith("action: hold review-round; "), cli.stdout);
      assert.equal(readFileSync(tsLedger, "utf8"), "");
      continue;
    }
    assert.equal(cli.exitCode, py.rc);
    assert.equal(cli.stdout, py.stdout);
    assert.deepEqual(stripKey(readFileSync(tsLedger, "utf8")), row);
    if (ref.includes("token="))
      assert.equal(
        cli.stderr,
        "advisory: removed URL credentials or forge query/fragment from --ref\n",
      );
  }
});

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

for (const ref of [
  "#0",
  "#007",
  "acme-widget#7",
  "#7",
  "gitlab.com/acme/widget#7",
  "localhost:8080/acme/widget#7",
  "gitea:3000/acme/widget#7",
  "#8",
  "sub/widget#7",
  "github.com-acme-widget#7",
  "gitlab.com-org-sub-widget#7",
  "custom-name#7",
  "PR-7",
  "GITEA:3000/acme/widget#7",
]) {
  void test("full retry and identity parity " + ref, (t) => {
    pinUuid(t);
    const host = ref.split("/")[0] ?? "";
    const port = host.includes(":") && host !== "GITEA:3000";
    const { cwd } = makeRepo(
      port
        ? { remote: "http://" + host + "/acme/widget.git" }
        : host === "gitlab.com"
          ? {
              remote: "https://gitlab.com/acme/widget.git",
              extraRemotes: [["mirror", "https://github.com/other/widget.git"]],
            }
          : ["sub/widget#7", "gitlab.com-org-sub-widget#7", "PR-7"].includes(ref)
            ? { remote: "https://gitlab.com/org/sub/widget.git" }
            : {},
    );
    if (ref === "custom-name#7")
      writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: custom-name\n");
    const { env, assets, tsLedger } = makeBox(
      ref === "#8" ? "preferences:\n  review:\n    max_self_passes: 0\n" : "",
    );
    const argv = [
      "--full",
      "--ref",
      ref,
      "--self",
      "--run-id",
      "r1",
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
      ...(port || ref === "#7" ? ["--repo", "other"] : []),
    ];
    const py = runPython(cwd, argv, env);
    const bytes = readFileSync(tsLedger, "utf8");
    writeFileSync(tsLedger, "");
    const native = runReviewRoundCommand(argv, { cwd, env: { ...env, AO_ALLOW_PYTHON: "0" } });
    assert.equal(native.status, "handled", JSON.stringify(native));
    if (py.rc === 0 && bytes.trim() !== "" && isUnverifiedRow(stripKey(bytes))) {
      // #3391: unverified --full refs hold before writing; verified kind=unknown and cap holds stay identical.
      assert.equal(native.exitCode, 3);
      assert.equal(native.stderr, "");
      assert.ok(native.stdout.startsWith("action: hold review-round; "), native.stdout);
      assert.equal(readFileSync(tsLedger, "utf8"), "");
      return;
    }
    assert.equal(native.stdout, py.stdout);
    assert.equal(native.exitCode, py.rc);
    assert.equal(readFileSync(tsLedger, "utf8"), bytes);
  });
}
