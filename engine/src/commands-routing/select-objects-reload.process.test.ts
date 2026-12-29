import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import { resetWrite } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const CATALOG = join(import.meta.dirname, "../../../skills/agent-orchestration/catalog.yaml");
const ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const ARGS = [
  "--role",
  "reviewer",
  "--ref",
  "github.com/acme/orchard#7",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--run-id",
  "auto",
  "--rubric",
  "size=1,uncertainty=1,deps=0,consequences=1,verification=1,coordination=0",
];
const FOREIGN = { event: "review-round", repo: "grove", ref: "#7", round: 1, result: "clean" };
const HANDBACK = { event: "handback-receipt", repo: "grove", ref: "#7", result: "ok" };
const RELOAD_ACTION =
  "action: select inputs changed while waiting for the reviews lock; rerun select\n";

// The object journal excludes pack directories in the filesystem timestamp race window.
async function stablePack(path: string): Promise<void> {
  const ready = lstatSync(path).ctimeMs + 2001;
  for (let i = 0; i < 25 && Date.now() < ready; i++) await setTimeout(100);
}

function gitWrapper(
  root: string,
  logPath: string,
  onBatch?: { call: number; cmd: string },
): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const countFile = join(root, "batch-count");
  const hook = onBatch ? `if [ "$n" = "${onBatch.call}" ]; then ${onBatch.cmd}; fi` : "";
  writeFileSync(
    join(bin, "git"),
    `#!/usr/bin/env bash
for arg in "$@"; do
  if [ "$arg" = "cat-file" ]; then
    case "$*" in
      *--batch-check*)
        tmp=$(mktemp)
        cat > "$tmp"
        lines=$(wc -l < "$tmp" | tr -d ' ')
        n=$(( $(cat ${JSON.stringify(countFile)} 2>/dev/null || echo 0) + 1 ))
        echo "$n" > ${JSON.stringify(countFile)}
        echo "batch:$lines" >> ${JSON.stringify(logPath)}
        ${JSON.stringify(realGit)} "$@" < "$tmp"
        rc=$?
        rm -f "$tmp"
        ${hook}
        exit $rc
        ;;
      *" -e "*) echo "exists:1" >> ${JSON.stringify(logPath)} ;;
    esac
    break
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  return `${bin}:${process.env.PATH}`;
}

function initRepo(dir: string, env: NodeJS.ProcessEnv, label = "orchard"): string {
  const g = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
        ...args,
      ],
      { cwd: dir, env, encoding: "utf8" },
    ).trim();
  mkdirSync(dir, { recursive: true });
  g("init", "-q", "-b", "main");
  writeFileSync(join(dir, "AGENTS.md"), `## Orchestration\n\n- Repo-name: ${label}\n`);
  g("add", ".");
  g("commit", "-qm", "init");
  g("remote", "add", "origin", "https://github.com/acme/orchard.git");
  return g("rev-parse", "HEAD");
}

function baseFixture(root: string) {
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(home, { recursive: true });
  const assetsPath = join(home, "assets.yaml");
  const catalog = join(home, "catalog.yaml");
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(assetsPath, ASSETS);
  writeFileSync(catalog, readFileSync(CATALOG, "utf8"));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    TZ: process.env.TZ,
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    AO_HOST_ID: "test",
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
  };
  initRepo(work, env);
  return { work, objects: join(work, ".git/objects"), assetsPath, catalog, ledger, env };
}

await test("F5: 1024 missing handback OIDs reload uses one batch-check per pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-f5-"));
  try {
    const f = baseFixture(root);
    const rows = Array.from({ length: 1024 }, (_, i) => ({
      ...HANDBACK,
      head: String(i + 1).padStart(40, "0"),
    }));
    writeFileSync(f.ledger, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    await stablePack(join(f.objects, "pack"));
    const log = join(root, "cat-file.log");
    resetWrite();
    const res = runSelect([...ARGS, "--catalog", f.catalog], {
      cwd: f.work,
      repoRoot: f.work,
      assetsPath: f.assetsPath,
      env: { ...f.env, PATH: gitWrapper(root, log) },
      selectHooks: {
        beforeLock: (attempt) => {
          if (attempt === 0) writeFileSync(f.catalog, readFileSync(f.catalog, "utf8") + "\n");
        },
      },
    });
    assert.equal(res.kind, "handled");
    assert.equal(res.exitCode, 0);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    const batches = lines.filter((l) => l.startsWith("batch:")).map((l) => Number(l.slice(6)));
    assert.equal(lines.filter((l) => l.startsWith("exists:")).length, 0);
    assert.equal(batches.length, 2);
    assert.ok(
      batches.every((size) => size >= 1024),
      JSON.stringify(batches),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const kind of ["pack", "alternates"] as const) {
  await test(`F3: ${kind} created between batch and second query during --catalog reload asks to retry`, async () => {
    const root = mkdtempSync(join(tmpdir(), "select-f3-"));
    try {
      const f = baseFixture(root);
      // Create an arriving commit in an unrelated repository so `work` does not have it yet.
      const other = join(root, "other");
      const arriving = initRepo(other, f.env, "arriving-other");
      const rows = [
        { ...FOREIGN, head: "1".padStart(40, "0") },
        { ...FOREIGN, head: arriving },
      ];
      const initial = rows.map((r) => JSON.stringify(r) + "\n").join("");
      writeFileSync(f.ledger, initial);
      await stablePack(join(f.objects, "pack"));
      const packCmd = `echo ${arriving} | git -C ${JSON.stringify(other)} pack-objects -q ${JSON.stringify(join(f.objects, "pack/arrived"))} >/dev/null`;
      const altCmd = `mkdir -p ${JSON.stringify(join(f.objects, "info"))} && echo ${JSON.stringify(join(other, ".git/objects"))} > ${JSON.stringify(join(f.objects, "info/alternates"))}`;
      const log = join(root, "cat-file.log");
      resetWrite();
      const res = runSelect([...ARGS, "--catalog", f.catalog], {
        cwd: f.work,
        repoRoot: f.work,
        assetsPath: f.assetsPath,
        env: {
          ...f.env,
          PATH: gitWrapper(root, log, { call: 2, cmd: kind === "pack" ? packCmd : altCmd }),
        },
        selectHooks: {
          beforeLock: (attempt) => {
            if (attempt === 0) writeFileSync(f.catalog, readFileSync(f.catalog, "utf8") + "\n");
          },
        },
      });
      assert.deepEqual(res, { kind: "handled", exitCode: 1, stdout: RELOAD_ACTION, stderr: "" });
      assert.equal(readFileSync(f.ledger, "utf8"), initial);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

await test("damaged pack object header keeps cat-file -e present behavior and defers selection to Python", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-damaged-pack-"));
  try {
    const f = baseFixture(root);
    // Create a second commit in its own pack so HEAD remains healthy.
    const g = (args: string[], input?: string) =>
      execFileSync(
        "git",
        ["-c", "user.name=T", "-c", "user.email=t@e", "-c", "gc.auto=0", ...args],
        { cwd: f.work, env: f.env, input, encoding: "utf8" },
      ).trim();
    const foreign = g(["commit-tree", "HEAD^{tree}", "-m", "foreign-packed"]);
    g(["pack-objects", "-q", ".git/objects/pack/foreign"], foreign + "\n");
    g(["prune-packed"]);
    const packDir = join(f.objects, "pack");
    const foreignPack = readdirSync(packDir).find(
      (n) => n.startsWith("foreign-") && n.endsWith(".pack"),
    );
    assert.ok(foreignPack !== undefined);
    const packPath = join(packDir, foreignPack);
    chmodSync(packPath, 0o644);
    const bytes = Buffer.from(readFileSync(packPath));
    // Corrupt the first object header byte (type 0 = OBJ_BAD).
    // Git's `cat-file -e` still exits 0, whereas `cat-file --batch-check=%(objectname) %(objecttype)`
    // prints `<oid> missing`!
    bytes[12] = 0x00;
    writeFileSync(packPath, bytes);
    assert.equal(
      execFileSync("git", ["cat-file", "-e", foreign], { cwd: f.work, env: f.env }).length,
      0,
    );
    await stablePack(packDir);

    const rows = [
      { ...FOREIGN, head: "1".padStart(40, "0") },
      { ...FOREIGN, head: foreign },
    ];
    writeFileSync(f.ledger, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    resetWrite();
    const res = runSelect(ARGS, {
      cwd: f.work,
      repoRoot: f.work,
      assetsPath: f.assetsPath,
      env: f.env,
    });
    assert.equal(res.kind, "defer");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F1: ignored quota-sample pointing to a truncated pack does not poison missing handback-receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-f1-truncated-"));
  try {
    const f = baseFixture(root);
    const g = (args: string[], input?: string) =>
      execFileSync(
        "git",
        ["-c", "user.name=T", "-c", "user.email=t@e", "-c", "gc.auto=0", ...args],
        { cwd: f.work, env: f.env, input, encoding: "utf8" },
      ).trim();
    const packed = g(["commit-tree", "HEAD^{tree}", "-m", "ignored-truncated"]);
    g(["pack-objects", "-q", ".git/objects/pack/trunc"], packed + "\n");
    g(["prune-packed"]);
    const packDir = join(f.objects, "pack");
    const truncPack = readdirSync(packDir).find(
      (n) => n.startsWith("trunc-") && n.endsWith(".pack"),
    );
    assert.ok(truncPack !== undefined);
    const packPath = join(packDir, truncPack);
    chmodSync(packPath, 0o644);
    truncateSync(packPath, 0);
    await stablePack(packDir);

    const rows = [
      { ...HANDBACK, head: "1".padStart(40, "0") },
      { event: "quota-sample", repo: "grove", ref: "#7", head: packed },
    ];
    writeFileSync(f.ledger, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    resetWrite();
    const res = runSelect(ARGS, {
      cwd: f.work,
      repoRoot: f.work,
      assetsPath: f.assetsPath,
      env: f.env,
    });
    assert.equal(res.kind, "handled");
    assert.equal(res.exitCode, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F1: ignored quota-sample in healthy pack with unreadable loose fanout dir does not defer missing handback-receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-f1-unreadable-fanout-"));
  let fanoutDir: string | undefined;
  try {
    const f = baseFixture(root);
    const g = (args: string[], input?: string) =>
      execFileSync(
        "git",
        ["-c", "user.name=T", "-c", "user.email=t@e", "-c", "gc.auto=0", ...args],
        { cwd: f.work, env: f.env, input, encoding: "utf8" },
      ).trim();
    const packed = g(["commit-tree", "HEAD^{tree}", "-m", "ignored-healthy-packed"]);
    g(["pack-objects", "-q", ".git/objects/pack/healthy"], packed + "\n");
    g(["prune-packed"]);
    fanoutDir = join(f.objects, packed.slice(0, 2));
    mkdirSync(fanoutDir, { recursive: true });
    chmodSync(fanoutDir, 0o000);
    await stablePack(join(f.objects, "pack"));

    const rows = [
      { ...HANDBACK, head: "1".padStart(40, "0") },
      { event: "quota-sample", repo: "grove", ref: "#7", head: packed },
    ];
    writeFileSync(f.ledger, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    resetWrite();
    const res = runSelect(ARGS, {
      cwd: f.work,
      repoRoot: f.work,
      assetsPath: f.assetsPath,
      env: f.env,
    });
    assert.equal(res.kind, "handled");
    assert.equal(res.exitCode, 0);
  } finally {
    if (fanoutDir !== undefined) chmodSync(fanoutDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F1 (#3840): ignored quota-sample in truncated pack with branch named after missing 40-hex OID completes select", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-f1-ambiguous-ref-"));
  try {
    const f = baseFixture(root);
    const g = (args: string[], input?: string) =>
      execFileSync(
        "git",
        ["-c", "user.name=T", "-c", "user.email=t@e", "-c", "gc.auto=0", ...args],
        { cwd: f.work, env: f.env, input, encoding: "utf8" },
      ).trim();
    const packed = g(["commit-tree", "HEAD^{tree}", "-m", "ignored-truncated-ambig"]);
    g(["pack-objects", "-q", ".git/objects/pack/trunc"], packed + "\n");
    g(["prune-packed"]);
    const packDir = join(f.objects, "pack");
    const truncPack = readdirSync(packDir).find(
      (n) => n.startsWith("trunc-") && n.endsWith(".pack"),
    );
    assert.ok(truncPack !== undefined);
    const packPath = join(packDir, truncPack);
    chmodSync(packPath, 0o644);
    truncateSync(packPath, 0);
    // Branch named after the 40-hex missing OID makes `git cat-file -e <oid>` exit 1 with a warning on stderr.
    const missingOid = "1".padStart(40, "0");
    g(["branch", missingOid, "HEAD"]);
    await stablePack(packDir);

    const rows = [
      { ...HANDBACK, head: missingOid },
      { event: "quota-sample", repo: "grove", ref: "#7", head: packed },
    ];
    writeFileSync(f.ledger, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    resetWrite();
    const res = runSelect(ARGS, {
      cwd: f.work,
      repoRoot: f.work,
      assetsPath: f.assetsPath,
      env: f.env,
    });
    assert.equal(res.kind, "handled");
    assert.equal(res.exitCode, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F2 (#3840): GIT_TRACE=1 on healthy repo with single missing OID falls back to singleLookup", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-f2-git-trace-missing-"));
  try {
    const f = baseFixture(root);
    const missingOid = "2".padStart(40, "0");
    writeFileSync(f.ledger, JSON.stringify({ ...HANDBACK, head: missingOid }) + "\n");
    await stablePack(join(f.objects, "pack"));
    const log = join(root, "cat-file.log");
    resetWrite();
    const res = runSelect(ARGS, {
      cwd: f.work,
      repoRoot: f.work,
      assetsPath: f.assetsPath,
      env: { ...f.env, GIT_TRACE: "1", PATH: gitWrapper(root, log) },
    });
    assert.equal(res.kind, "handled");
    assert.equal(res.exitCode, 0);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(lines, ["batch:1", "exists:1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F2b (#3840): GIT_TRACE=1 on healthy repo with single present OID falls back to singleLookup and returns true", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-f2b-git-trace-present-"));
  try {
    const f = baseFixture(root);
    const headOid = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: f.work,
      env: f.env,
      encoding: "utf8",
    }).trim();
    writeFileSync(f.ledger, JSON.stringify({ ...HANDBACK, head: headOid }) + "\n");
    await stablePack(join(f.objects, "pack"));
    const log = join(root, "cat-file.log");
    resetWrite();
    const res = runSelect(ARGS, {
      cwd: f.work,
      repoRoot: f.work,
      assetsPath: f.assetsPath,
      env: { ...f.env, GIT_TRACE: "1", PATH: gitWrapper(root, log) },
    });
    // Present commit defers selection to Python (NOT "Git object lookup failed").
    assert.equal(res.kind, "defer");
    assert.equal(res.reason, "other rows name the pull request");
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.deepEqual(lines, ["batch:1", "exists:1", "exists:1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F2 (#3840): multiple missing OIDs with GIT_TRACE=1 run failing batch only once", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-f2-git-trace-multi-"));
  try {
    const f = baseFixture(root);
    const rows = [1, 2, 3].map((i) => ({ ...HANDBACK, head: String(i).padStart(40, "0") }));
    writeFileSync(f.ledger, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    await stablePack(join(f.objects, "pack"));
    const log = join(root, "cat-file.log");
    resetWrite();
    const res = runSelect(ARGS, {
      cwd: f.work,
      repoRoot: f.work,
      assetsPath: f.assetsPath,
      env: { ...f.env, GIT_TRACE: "1", PATH: gitWrapper(root, log) },
    });
    assert.equal(res.kind, "handled");
    assert.equal(res.exitCode, 0);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(lines.filter((l) => l.startsWith("batch:")).length, 1);
    assert.equal(lines.filter((l) => l === "exists:1").length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
