// Differential and FIFO/concurrent-writer tests for symlinked ledgers against Python orch.py.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDispatchCheck, type DispatchEnv } from "../../commands-dispatch/entry.ts";
import {
  flags,
  lines,
  receipt,
  root as repoRoot,
  sandbox,
  type Case,
  type Sandbox,
} from "../../commands-dispatch/verdict-harness.process.test.ts";
import { runSelect } from "../../commands-routing/select.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const orch = join(repoRoot, "skills/agent-orchestration/scripts/orch.py");
const norm = (text: string): string =>
  text
    .split("\n")
    .map((raw) => {
      if (raw === "") return "";
      const row = JSON.parse(raw) as Record<string, unknown>;
      if ("idempotency_key" in row) row.idempotency_key = "<KEY>";
      return JSON.stringify(row);
    })
    .join("\n");

function isolatedEnv(box: Sandbox, base: string): Record<string, string> {
  const codexHome = join(base, "codex-home");
  const claudeDir = join(base, "claude-config");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  return {
    PATH: box.env.PATH ?? "",
    HOME: box.home,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    XDG_STATE_HOME: box.env.XDG_STATE_HOME ?? join(box.home, "state"),
    XDG_CACHE_HOME: join(box.home, "cache"),
    AGENT_ORCHESTRATION_ASSETS: box.env.AGENT_ORCHESTRATION_ASSETS,
    AO_HOST_ID: box.env.AO_HOST_ID ?? "h",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

function withIsolatedPair(
  spec: Case,
  setup: (box: Sandbox, base: string) => { target: string; link: string },
  run: (ctx: {
    py: { box: Sandbox; env: Record<string, string>; target: string; link: string };
    ts: {
      box: Sandbox;
      env: Record<string, string>;
      dispatchEnv: DispatchEnv;
      target: string;
      link: string;
    };
  }) => void,
): void {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ao-symlink-diff-")));
  try {
    const pyBase = join(base, "py");
    const tsBase = join(base, "ts");
    mkdirSync(pyBase);
    mkdirSync(tsBase);
    const pyBox = sandbox(spec, pyBase);
    const tsBox = sandbox(spec, tsBase);
    const pyPaths = setup(pyBox, pyBase);
    const tsPaths = setup(tsBox, tsBase);
    const pyEnv = isolatedEnv(pyBox, pyBase);
    const tsEnv = isolatedEnv(tsBox, tsBase);
    const dispatchEnv: DispatchEnv = {
      cwd: tsBox.cwd,
      assetsPath: join(tsBox.home, "assets.yaml"),
      repoRoot: tsBox.work,
      env: tsEnv,
    };
    run({
      py: { box: pyBox, env: pyEnv, ...pyPaths },
      ts: { box: tsBox, env: tsEnv, dispatchEnv, ...tsPaths },
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function runPython(
  cwd: string,
  argv: readonly string[],
  env: Record<string, string>,
  cmd = "dispatch-check",
) {
  return spawnSync("python3", ["-I", orch, cmd, ...argv], {
    cwd,
    encoding: "utf8",
    env: { ...env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
  });
}

void test("negative control: symlink to FIFO defers without blocking or locking", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ao-symlink-fifo-")));
  try {
    const box = sandbox({ name: "defer-fifo", ledger: lines(receipt()) }, base);
    const env = isolatedEnv(box, base);
    const fifo = join(base, "pipe.jsonl");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const link = join(box.home, "ledger.jsonl");
    unlinkSync(link);
    symlinkSync(fifo, link);
    const out = runDispatchCheck(flags(), {
      cwd: box.cwd,
      assetsPath: join(box.home, "assets.yaml"),
      repoRoot: box.work,
      env,
    });
    assert.equal(out.status, "defer", JSON.stringify(out));
    assert.equal(out.reason, "unsupported ledger layout");
    assert.equal(existsSync(`${fifo}.reviews.lock.sqlite`), false);
    assert.equal(existsSync(`${link}.reviews.lock.sqlite`), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void test("differential: dispatch-check answers symlinked ledger natively and matches Python", () => {
  const seed = lines(receipt());
  withIsolatedPair(
    { name: "symlink-file", ledger: seed },
    (box, base) => {
      const ledger = join(box.home, "ledger.jsonl");
      const targetDir = join(base, "real-store");
      mkdirSync(targetDir);
      const target = join(targetDir, "actual-ledger.jsonl");
      renameSync(ledger, target);
      symlinkSync(target, ledger);
      return { target, link: ledger };
    },
    ({ py, ts }) => {
      const argv = flags();
      const pyOut = runPython(py.box.cwd, argv, py.env);
      const tsOut = runDispatchCheck(argv, ts.dispatchEnv);
      assert.equal(tsOut.status, "handled", JSON.stringify(tsOut));
      assert.equal(tsOut.exitCode, pyOut.status);
      assert.equal(tsOut.stdout, pyOut.stdout);
      assert.equal(tsOut.stderr, pyOut.stderr);
      assert.equal(norm(readFileSync(ts.target, "utf8")), norm(readFileSync(py.target, "utf8")));
      assert.equal(existsSync(`${ts.target}.reviews.lock.sqlite`), true);
      assert.equal(existsSync(`${ts.link}.reviews.lock.sqlite`), false);
    },
  );
});

void test("differential: dispatch-check answers symlinked parent dir + relative symlink natively", () => {
  const seed = lines(receipt());
  withIsolatedPair(
    { name: "symlink-parent-and-file", ledger: seed },
    (box, base) => {
      const ledger = join(box.home, "ledger.jsonl");
      const targetDir = join(base, "real-store");
      mkdirSync(targetDir);
      const target = join(targetDir, "ledger-real.jsonl");
      renameSync(ledger, target);
      symlinkSync("../real-store/ledger-real.jsonl", ledger);
      const dirLink = join(base, "home-link");
      symlinkSync(box.home, dirLink);
      return { target, link: join(dirLink, "ledger.jsonl") };
    },
    ({ py, ts }) => {
      const pyArgv = [...flags(), "--ledger", py.link];
      const tsArgv = [...flags(), "--ledger", ts.link];
      const pyOut = runPython(py.box.cwd, pyArgv, py.env);
      const tsOut = runDispatchCheck(tsArgv, ts.dispatchEnv);
      assert.equal(tsOut.status, "handled", JSON.stringify(tsOut));
      assert.equal(tsOut.exitCode, pyOut.status);
      assert.equal(tsOut.stdout, pyOut.stdout);
      assert.equal(tsOut.stderr, pyOut.stderr);
      assert.equal(norm(readFileSync(ts.target, "utf8")), norm(readFileSync(py.target, "utf8")));
    },
  );
});

void test("differential: concurrent irrelevant append through symlink commits natively without reload", () => {
  const seed = lines(receipt());
  const extra = `${JSON.stringify({ event: "usage", repo: "other", ref: "#99" })}\n`;
  withIsolatedPair(
    { name: "symlink-concurrent-usage", ledger: seed },
    (box, base) => {
      const ledger = join(box.home, "ledger.jsonl");
      const targetDir = join(base, "real-store");
      mkdirSync(targetDir);
      const target = join(targetDir, "actual.jsonl");
      renameSync(ledger, target);
      symlinkSync(target, ledger);
      return { target, link: ledger };
    },
    ({ py, ts }) => {
      const argv = flags();
      appendFileSync(py.link, extra);
      const pyOut = runPython(py.box.cwd, argv, py.env);
      const reloads: number[] = [];
      let appended = false;
      const tsOut = runDispatchCheck(argv, ts.dispatchEnv, {
        beforeLock: () => {
          if (!appended) {
            appended = true;
            appendFileSync(ts.link, extra);
          }
        },
        onReload: (attempt) => reloads.push(attempt),
      });
      assert.equal(tsOut.status, "handled", JSON.stringify(tsOut));
      assert.deepEqual(reloads, []);
      assert.equal(tsOut.exitCode, pyOut.status);
      assert.equal(tsOut.stdout, pyOut.stdout);
      assert.equal(norm(readFileSync(ts.target, "utf8")), norm(readFileSync(py.target, "utf8")));
    },
  );
});

void test("M1-M3 negative control: repointing symlink before lock never writes to stale target A", () => {
  const seed = lines(receipt());
  withIsolatedPair(
    { name: "symlink-repoint-before-lock", ledger: seed },
    (box, base) => {
      const ledger = join(box.home, "ledger.jsonl");
      const targetDir = join(base, "real-store");
      mkdirSync(targetDir);
      const targetA = join(targetDir, "a.jsonl");
      const targetB = join(targetDir, "b.jsonl");
      renameSync(ledger, targetA);
      writeFileSync(targetB, "");
      symlinkSync(targetA, ledger);
      return { target: targetA, link: ledger };
    },
    ({ py, ts }) => {
      const argv = flags();
      const targetB = join(ts.target, "..", "b.jsonl");
      const pyTargetB = join(py.target, "..", "b.jsonl");
      // Apply the same repoint to Python before running so Python is the strict fresh-read oracle.
      unlinkSync(py.link);
      symlinkSync(pyTargetB, py.link);
      const pyOut = runPython(py.box.cwd, argv, py.env);

      let repointed = false;
      const tsOut = runDispatchCheck(argv, ts.dispatchEnv, {
        beforeLock: () => {
          if (!repointed) {
            repointed = true;
            unlinkSync(ts.link);
            symlinkSync(targetB, ts.link);
          }
        },
      });
      assert.equal(tsOut.status, "handled", JSON.stringify(tsOut));
      assert.equal(tsOut.exitCode, pyOut.status);
      assert.equal(tsOut.stdout, pyOut.stdout);
      assert.equal(readFileSync(ts.target, "utf8"), seed, "stale target A must remain untouched");
      assert.equal(readFileSync(targetB, "utf8"), "", "target B has no receipt so stays empty");
    },
  );
});

void test("M1-M3 negative control: repointing symlink inside lock never writes to stale target A", () => {
  const seed = lines(receipt());
  withIsolatedPair(
    { name: "symlink-repoint-inside-lock", ledger: seed },
    (box, base) => {
      const ledger = join(box.home, "ledger.jsonl");
      const targetDir = join(base, "real-store");
      mkdirSync(targetDir);
      const targetA = join(targetDir, "a.jsonl");
      const targetB = join(targetDir, "b.jsonl");
      renameSync(ledger, targetA);
      writeFileSync(targetB, "");
      symlinkSync(targetA, ledger);
      return { target: targetA, link: ledger };
    },
    ({ py, ts }) => {
      const argv = flags();
      const targetB = join(ts.target, "..", "b.jsonl");
      const pyTargetB = join(py.target, "..", "b.jsonl");
      unlinkSync(py.link);
      symlinkSync(pyTargetB, py.link);
      const pyOut = runPython(py.box.cwd, argv, py.env);

      let repointed = false;
      const tsOut = runDispatchCheck(argv, ts.dispatchEnv, {
        insideLock: () => {
          if (!repointed) {
            repointed = true;
            unlinkSync(ts.link);
            symlinkSync(targetB, ts.link);
          }
        },
      });
      assert.equal(tsOut.status, "handled", JSON.stringify(tsOut));
      assert.equal(tsOut.exitCode, pyOut.status);
      assert.equal(tsOut.stdout, pyOut.stdout);
      assert.equal(readFileSync(ts.target, "utf8"), seed, "stale target A must remain untouched");
      assert.equal(readFileSync(targetB, "utf8"), "", "target B has no receipt so stays empty");
    },
  );
});

void test("M1-M3 negative control: target rotation under symlink before lock reloads and matches Python", () => {
  const seed = lines(receipt());
  const usageRow = `${JSON.stringify({ event: "usage", repo: "other", ref: "#99" })}\n`;
  withIsolatedPair(
    { name: "symlink-rotate-before-lock", ledger: seed },
    (box, base) => {
      const ledger = join(box.home, "ledger.jsonl");
      const targetDir = join(base, "real-store");
      mkdirSync(targetDir);
      const target = join(targetDir, "actual.jsonl");
      renameSync(ledger, target);
      symlinkSync(target, ledger);
      return { target, link: ledger };
    },
    ({ py, ts }) => {
      const argv = flags();
      renameSync(py.target, `${py.target}.archive-0000000000000001`);
      writeFileSync(py.target, usageRow);
      const pyOut = runPython(py.box.cwd, argv, py.env);

      let rotated = false;
      const reloads: number[] = [];
      const tsOut = runDispatchCheck(argv, ts.dispatchEnv, {
        beforeLock: () => {
          if (!rotated) {
            rotated = true;
            renameSync(ts.target, `${ts.target}.archive-0000000000000001`);
            writeFileSync(ts.target, usageRow);
          }
        },
        onReload: (attempt) => reloads.push(attempt),
      });
      assert.equal(tsOut.status, "handled", JSON.stringify(tsOut));
      assert.deepEqual(reloads, [1]);
      assert.equal(tsOut.exitCode, pyOut.status);
      assert.equal(tsOut.stdout, pyOut.stdout);
      assert.equal(norm(readFileSync(ts.target, "utf8")), norm(readFileSync(py.target, "utf8")));
      assert.equal(readFileSync(`${ts.target}.archive-0000000000000001`, "utf8"), seed);
    },
  );
});

void test("differential: sibling consumers (select read-only, review-round) answer symlinked ledger natively", () => {
  const seed = lines({ event: "usage", repo: "other", ref: "#99" });
  const yamlAssets = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";
  withIsolatedPair(
    { name: "symlink-siblings", ledger: seed },
    (box, base) => {
      writeFileSync(join(box.home, "assets.yaml"), yamlAssets);
      const ledger = join(box.home, "ledger.jsonl");
      const targetDir = join(base, "real-store");
      mkdirSync(targetDir);
      const target = join(targetDir, "actual.jsonl");
      renameSync(ledger, target);
      symlinkSync(target, ledger);
      return { target, link: ledger };
    },
    ({ py, ts }) => {
      // 1. Sibling consumer: select (read-only) with AO_LEDGER_CACHE=0.
      const selectArgs = [
        "--role",
        "implementer",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--available",
        "claude:claude-opus-5-5",
      ];
      const pySel = runPython(
        py.box.cwd,
        selectArgs,
        { ...py.env, AO_LEDGER_CACHE: "0" },
        "select",
      );
      const tsSel = runSelect(selectArgs, {
        cwd: ts.box.cwd,
        assetsPath: ts.dispatchEnv.assetsPath,
        repoRoot: ts.box.work,
        env: { ...ts.env, AO_LEDGER_CACHE: "0" },
      });
      assert.equal(tsSel.kind, "handled", JSON.stringify(tsSel));
      assert.equal(tsSel.exitCode, pySel.status);
      assert.equal(tsSel.stdout, pySel.stdout);
      assert.equal(readFileSync(ts.target, "utf8"), seed);

      // 2. Sibling consumer: review-round --brief (read-only) answers natively over symlinked ledger.
      const briefArgs = [
        "--ref",
        "github.com/o/r#12",
        "--brief",
        "--now",
        "2026-03-02T12:00:00+00:00",
        "--repo-dir",
        ".",
      ];
      const pyBrief = runPython(py.box.cwd, briefArgs, py.env, "review-round");
      const tsBrief = runReviewRoundCommand(briefArgs, {
        cwd: ts.box.cwd,
        env: { ...ts.env, AO_ALLOW_PYTHON: "0" },
        home: ts.env.HOME,
      });
      assert.equal(tsBrief.status, "handled", JSON.stringify(tsBrief));
      assert.equal(tsBrief.exitCode, pyBrief.status);
      assert.equal(tsBrief.stdout, pyBrief.stdout);
      assert.equal(readFileSync(ts.target, "utf8"), seed);
    },
  );
});

void test("M1-M3 negative control: dangling or forbidden symlink defers before any write or lock", () => {
  for (const kind of ["dangling", "order", "rollup", "dir"] as const) {
    const base = realpathSync(mkdtempSync(join(tmpdir(), `ao-symlink-defer-${kind}-`)));
    try {
      const box = sandbox({ name: `defer-${kind}`, ledger: lines(receipt()) }, base);
      const env = isolatedEnv(box, base);
      const ledger = join(box.home, "ledger.jsonl");
      unlinkSync(ledger);
      let target: string;
      if (kind === "dangling") target = join(base, "missing.jsonl");
      else if (kind === "order") {
        target = join(base, "other.jsonl.order");
        writeFileSync(target, lines(receipt()));
      } else if (kind === "rollup") {
        target = join(base, "other.jsonl.rollup-0000000000000001");
        writeFileSync(target, lines(receipt()));
      } else {
        target = join(base, "dir-target");
        mkdirSync(target);
      }
      symlinkSync(target, ledger);
      const out = runDispatchCheck(flags(), {
        cwd: box.cwd,
        assetsPath: join(box.home, "assets.yaml"),
        repoRoot: box.work,
        env,
      });
      assert.equal(out.status, "defer", `${kind}: ${JSON.stringify(out)}`);
      assert.equal(out.reason, "unsupported ledger layout");
      assert.equal(existsSync(`${target}.reviews.lock.sqlite`), false);
      assert.equal(existsSync(`${ledger}.reviews.lock.sqlite`), false);
      if (kind === "order" || kind === "rollup")
        assert.equal(readFileSync(target, "utf8"), lines(receipt()));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

void test("differential (F2 & F3): 40-hop chain and dir-symlink-before-.. match Python natively", () => {
  const seed = lines(receipt());
  for (const mode of ["hops-40", "dir-symlink-dotdot"] as const) {
    withIsolatedPair(
      { name: `diff-${mode}`, ledger: seed },
      (box, base) => {
        const ledger = join(box.home, "ledger.jsonl");
        if (mode === "hops-40") {
          const targetDir = join(base, "real-store");
          mkdirSync(targetDir);
          const target = join(targetDir, "actual.jsonl");
          renameSync(ledger, target);
          let prev = target;
          for (let i = 40; i >= 2; i--) {
            const hop = join(targetDir, `h-${i}.jsonl`);
            symlinkSync(prev, hop);
            prev = hop;
          }
          symlinkSync(prev, ledger);
          return { target, link: ledger };
        }
        const store = join(base, "store");
        mkdirSync(join(store, "sub"), { recursive: true });
        const target = join(store, "actual.jsonl");
        renameSync(ledger, target);
        symlinkSync(join(store, "sub"), join(box.home, "mount"));
        symlinkSync("mount/../actual.jsonl", ledger);
        return { target, link: ledger };
      },
      ({ py, ts }) => {
        const argv = flags();
        const pyOut = runPython(py.box.cwd, argv, py.env);
        const tsOut = runDispatchCheck(argv, ts.dispatchEnv);
        assert.equal(tsOut.status, "handled", `${mode}: ${JSON.stringify(tsOut)}`);
        assert.equal(tsOut.exitCode, pyOut.status, mode);
        assert.equal(tsOut.stdout, pyOut.stdout, mode);
        assert.equal(norm(readFileSync(ts.target, "utf8")), norm(readFileSync(py.target, "utf8")));
      },
    );
  }
});
