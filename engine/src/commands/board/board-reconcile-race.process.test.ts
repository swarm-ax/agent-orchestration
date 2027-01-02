import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALPHA,
  flowReply,
  forge,
  ghStub,
  NOW,
  openStates,
  PREFERENCE,
} from "../../../tooling/parity/board-reconcile-fixture.ts";
import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runBoard } from "./entry.ts";

const LOCK = ".forge-states.json.lock.sqlite";
const TMP = process.env["TMPDIR"] ?? "/tmp";
const PLAIN = "version: 1\n";
const CREATED = "2026-03-01T00:00:00Z";
const RUN = ["--reconcile", "--now", NOW];
const FORGE = ["--reconcile", "--forge-repo", "acme/widgets", "--now", NOW];
const KNOWN = '{"acme/widgets": {}}';
const UNVERIFIED =
  '{"acme/other":{"99":{"state":"closed","ts":"2026-03-20T12:00:00+00:00","signatures":[],"signature_unverified":1}}}';
const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const stateAndNoIssues = ghStub(`if (q.includes("issueOrPullRequest")) {${openStates(CREATED)}}
else if (q.includes("states:OPEN")) console.log(JSON.stringify({ data: {
  repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
else process.exit(1);`);

function runConcurrentCacheRace(
  args: string[],
  opts: {
    assets: string;
    gh: string;
    inject: string;
    cache?: string;
    ledger?: string;
    afterFirstReplace?: boolean;
    failFirstReplace?: boolean;
  },
) {
  const box = mkdtempSync(join(TMP, "board-rec-race-"));
  const home = join(box, "home"),
    work = join(box, "work"),
    bin = join(box, "bin");
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work);
  mkdirSync(bin);
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, opts.assets);
  writeFileSync(join(home, "plans", "a.md"), ALPHA["a.md"]);
  if (opts.cache !== undefined) writeFileSync(join(home, ".forge-states.json"), opts.cache);
  if (opts.ledger !== undefined) writeFileSync(join(home, "ledger.jsonl"), opts.ledger);
  writeFileSync(join(bin, "gh"), opts.gh, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: home, LANG: "C.UTF-8" };
  const { openSync, lstatSync, renameSync } = fs;
  let planReads = 0,
    replaces = 0,
    injected = false,
    lockAfterFirstReplace = false;
  fs.openSync = (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
    if (String(p).endsWith("a.md")) planReads += 1;
    return openSync(p, flags, mode);
  };
  fs.lstatSync = ((p: fs.PathLike, options?: fs.StatOptions) => {
    if (planReads >= 2 && String(p).endsWith(LOCK)) {
      if (replaces >= 1) lockAfterFirstReplace = true;
      if (!injected && opts.afterFirstReplace !== true) {
        injected = true;
        writeFileSync(join(home, ".forge-states.json"), opts.inject);
      }
    }
    return lstatSync(p, options as never);
  }) as typeof fs.lstatSync;
  fs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith(".forge-states.json")) {
      replaces += 1;
      if (opts.failFirstReplace === true && replaces === 1) {
        if (opts.afterFirstReplace === true && !injected) {
          injected = true;
          writeFileSync(join(home, ".forge-states.json"), opts.inject);
        }
        throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      }
      renameSync(from, to);
      if (opts.afterFirstReplace === true && opts.failFirstReplace !== true && replaces === 1) {
        injected = true;
        writeFileSync(join(home, ".forge-states.json"), opts.inject);
      }
      return;
    }
    renameSync(from, to);
  };
  syncBuiltinESMExports();
  try {
    const tsRes = guardDefer(["board", ...args], () =>
      runBoard(args, { cwd: work, assetsPath, home, env: { ...env, AO_ALLOW_PYTHON: "0" } }),
    );
    const cachePath = join(home, ".forge-states.json");
    const tsCache = existsSync(cachePath) ? readFileSync(cachePath, "utf8") : undefined;
    return { tsRes, tsCache, injected, lockAfterFirstReplace, replaces };
  } finally {
    fs.openSync = openSync;
    fs.lstatSync = lstatSync;
    fs.renameSync = renameSync;
    syncBuiltinESMExports();
    rmSync(box, { recursive: true, force: true });
  }
}

function runPythonBoard(args: string[], opts: { assets: string; gh: string; cache: string }) {
  const box = mkdtempSync(join(TMP, "board-rec-py-f3-"));
  try {
    const home = join(box, "home"),
      work = join(box, "work"),
      bin = join(box, "bin");
    mkdirSync(join(home, "plans"), { recursive: true });
    mkdirSync(work);
    mkdirSync(bin);
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(assetsPath, opts.assets);
    writeFileSync(join(home, "plans", "a.md"), ALPHA["a.md"]);
    writeFileSync(join(home, ".forge-states.json"), opts.cache);
    writeFileSync(join(bin, "gh"), opts.gh, { mode: 0o755 });
    const pyRes = spawnSync("python3", ["-I", ORCH, "board", ...args], {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        HOME: home,
        LANG: "C.UTF-8",
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
      },
    });
    return { pyRes, pyCache: readFileSync(join(home, ".forge-states.json"), "utf8") };
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

// Final-review F3: concurrent unmodelable cache shapes before the first write lock defer cleanly.
void test("f3: concurrent unmodelable shapes before the first write lock defer with zero bytes written", () => {
  const unmodelable: [string, string][] = [
    ["nonboolean signature_unverified", UNVERIFIED],
    [
      "unsupported ISO ts",
      '{"acme/other":{"99":{"state":"closed","ts":"2026-W52-6T12:00:00Z","signatures":[]}}}',
    ],
    [
      "repeated normalized repo key",
      '{"acme/other":{"99":{"state":"closed","ts":"2026-03-20T12:00:00+00:00"}},"ACME/OTHER":{"99":{"state":"closed","ts":"2026-03-20T12:00:00+00:00"}}}',
    ],
  ];
  const gh = forge(openStates(CREATED));
  for (const [label, payload] of unmodelable) {
    for (const assets of [PLAIN, PREFERENCE]) {
      const { tsRes, tsCache, injected } = runConcurrentCacheRace(RUN, {
        assets,
        gh,
        inject: payload,
      });
      assert.equal(injected, true, label);
      assert.equal(tsRes.status, "defer", `${label} (${assets})`);
      assert.equal(tsCache, payload, `${label} (${assets}): zero bytes written to cache`);
    }
  }
  const py = runPythonBoard(RUN, { assets: PLAIN, gh, cache: UNVERIFIED });
  assert.equal(py.pyRes.status, 0);
  assert.ok(py.pyRes.stdout.includes("quiet: acme/widgets#1\n"), py.pyRes.stdout);
});

// F3 concurrent modelable shapes (non-string state, bad signatures type) match Python natively.
void test("f3: concurrent non-string state and bad signatures type stay native with Python parity", () => {
  const payload =
    '{"acme/other":{"99":{"state":123,"ts":"2026-03-20T12:00:00+00:00","signatures":"bad"}}}';
  const gh = forge(openStates(CREATED));
  for (const assets of [PLAIN, PREFERENCE]) {
    const { tsRes, tsCache, injected } = runConcurrentCacheRace(RUN, {
      assets,
      gh,
      inject: payload,
    });
    const py = runPythonBoard(RUN, { assets, gh, cache: payload });
    assert.equal(injected, true, assets);
    assert.equal(tsRes.status, "handled", assets);
    assert.equal(tsRes.exitCode, 0, assets);
    assert.equal(py.pyRes.status, 0, assets);
    assert.equal(tsCache, py.pyCache, assets);
    assert.equal(tsRes.stdout, py.pyRes.stdout, assets);
  }
});

// F3 concurrent writer between phase 1 and phase 2 / signatures phase never defers post-write.
void test("f3: concurrent unmodelable shape across phases never defers post-write", () => {
  const ledger =
    '{"ts":"2026-03-19T10:00:00+00:00","event":"failure","repo":"acme/widgets","issue":"1"}\n';
  const payload =
    '{"acme/other":{"99":{"state":"closed","ts":"2026-03-20T12:00:00+00:00","signatures":[],"signature_unverified":1}}}';
  const gh = forge(openStates(CREATED), flowReply(CREATED));
  for (const assets of [PLAIN, PREFERENCE]) {
    // Phase 1 hits ENOSPC (0 bytes written), another writer inserts payload before phase 2 lock.
    const race = runConcurrentCacheRace(RUN, {
      assets,
      gh,
      ledger,
      inject: payload,
      afterFirstReplace: true,
      failFirstReplace: true,
    });
    assert.equal(race.injected, true, assets);
    assert.equal(race.replaces, 1, `${assets}: phase 2 must not write after pre-write defer`);
    assert.equal(race.tsRes.status, "defer", assets);
    assert.equal(race.tsCache, payload, `${assets}: zero bytes written after phase-1 ENOSPC`);
    // When phase 1 succeeds, phase 1 + signatures share one lock and never defer post-write.
    const single = runConcurrentCacheRace(FORGE, {
      assets,
      gh: stateAndNoIssues,
      cache: KNOWN,
      inject: payload,
      afterFirstReplace: true,
    });
    assert.equal(single.injected, true, assets);
    assert.equal(single.replaces, 3, `${assets}: phase 1, signatures and flow each replace`);
    assert.equal(
      single.lockAfterFirstReplace,
      false,
      `${assets}: no lock release/re-acquire between phase 1 and later phases`,
    );
    assert.equal(single.tsRes.status, "handled", assets);
    assert.equal(single.tsRes.exitCode, 0, assets);
  }
});
