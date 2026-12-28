// Suite 2 differential tests for K3 native `status` command against Python (#618).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { runStatusCommand } from "./entry.ts";
import { assetsLockPath, withAssetsLock } from "./lock.ts";
import { nodeAssetsFileOps, resolveAssetsTarget, type AssetsFileOps } from "./transaction.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T01:02:03+00:00";

function sandbox(t: TestContext): string {
  const base =
    [process.env.TMPDIR, process.env.TMP, process.env.TEMP].find(
      (value) => value !== undefined && value !== "",
    ) ?? "/tmp";
  const dir = mkdtempSync(join(base, "ao-k3-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const modeOf = (path: string): number => lstatSync(path).mode & 0o777;

function makeEnv(home: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: home,
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    AO_NATIVE: "0",
    AO_REQUIRE_ENGINE_SANDBOX: "1",
    ...extra,
  };
}

function runPythonStatus(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync("python3", [ORCH_PY, "status", ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });
  assert.equal(res.error, undefined, `python3 failed: ${String(res.error)}`);
  return {
    exitCode: res.status ?? -1,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

type DiffCase = {
  readonly label: string;
  readonly initial?: string;
  readonly initialMode?: number;
  readonly symlink?: "existing" | "dangling";
  readonly argv: (assetsFile: string) => string[];
  readonly useEnvAssets?: boolean;
  readonly useDefaultHome?: boolean;
  readonly expectFile?: boolean;
  readonly expectExit?: number;
};

const RICH_FIXTURE = [
  "# Top-level header comment",
  "version: 1",
  "updated: 2026-12-24T00:00:00+00:00 # keep timestamp note",
  "preferences:",
  "  daemon:",
  "    durability: off",
  "providers:",
  "  # Provider comment",
  "  - id: alpha # alpha note",
  "    status: exhausted # old status comment",
  "    exhausted_until: 2026-12-26T00:00:00+00:00",
  "    status_note: rate limit hit",
  "    unparsed: raw error",
  "    aliases: [alp, AlphaOne]",
  "    tags: [fast, primary]",
  "    custom_key: preserve-me",
  "  - id: beta",
  "    status: ok",
  "    groups:",
  "      - name: g1",
  "        models: [m1, m2]",
  "",
  "",
].join("\n");

const DIFF_CASES: readonly DiffCase[] = [
  {
    label: "ok clears exhausted_until, status_note, unparsed and preserves comments",
    initial: RICH_FIXTURE,
    initialMode: 0o644,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "low keeps exhausted_until, status_note, unparsed",
    initial: RICH_FIXTURE,
    initialMode: 0o644,
    argv: (f) => ["alpha", "low", "--assets", f, "--now", NOW],
  },
  {
    label: "ok on provider already ok without cleared keys",
    initial: RICH_FIXTURE,
    argv: (f) => ["beta", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "low on provider currently ok",
    initial: RICH_FIXTURE,
    argv: (f) => ["beta", "low", "--assets", f, "--now", NOW],
  },
  {
    label: "ok on unknown provider appends new block",
    initial: RICH_FIXTURE,
    argv: (f) => ["gamma", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "low on unknown provider appends new block",
    initial: RICH_FIXTURE,
    argv: (f) => ["gamma", "low", "--assets", f, "--now", NOW],
  },
  {
    label: "ok resolves alias case-insensitively and prints requested name",
    initial: RICH_FIXTURE,
    argv: (f) => ["ALPHAONE", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "low resolves short alias",
    initial: RICH_FIXTURE,
    argv: (f) => ["alp", "low", "--assets", f, "--now", NOW],
  },
  {
    label: "ok on missing assets file creates file with mode 0600",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "low on missing assets file creates file with mode 0600",
    argv: (f) => ["codex", "low", "--assets", f, "--now", NOW],
  },
  {
    label: "ok on empty assets file",
    initial: "",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "ok on assets without providers section",
    initial: "version: 1\nupdated: 2026-12-24T00:00:00+00:00\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "ok on assets without updated line inserts after version",
    initial: "version: 1\nproviders:\n  - id: codex\n    status: low\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "ok on assets without version or updated inserts at top",
    initial: "providers:\n  - id: codex\n    status: low\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "ok on symlinked existing assets writes through link",
    initial: RICH_FIXTURE,
    initialMode: 0o644,
    symlink: "existing",
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "low on dangling symlink creates target through link",
    symlink: "dangling",
    argv: (f) => ["codex", "low", "--assets", f, "--now", NOW],
  },
  {
    label: "ok with --now Z timestamp",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", "2026-12-25T05:06:07Z"],
  },
  {
    label: "ok with --now negative zero offset normalizes to +00:00",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", "2026-12-25T05:06:07-00:00"],
  },
  {
    label: "ok with --now offset and microseconds",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", "2026-12-25T05:06:07.987654+02:00"],
  },
  {
    label: "ok with --now date-only",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", "2026-12-25"],
  },
  {
    label: "ok with flags before positionals",
    initial: RICH_FIXTURE,
    argv: (f) => ["--now", NOW, "--assets", f, "alpha", "ok"],
  },
  {
    label: "ok with --assets= and --full",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", `--assets=${f}`, "--now", NOW, "--full"],
  },
  {
    label: "ok with AGENT_ORCHESTRATION_ASSETS env var",
    initial: RICH_FIXTURE,
    useEnvAssets: true,
    argv: () => ["alpha", "ok", "--now", NOW],
  },
  {
    label: "ok with default HOME assets path",
    initial: RICH_FIXTURE,
    useDefaultHome: true,
    argv: () => ["alpha", "ok", "--now", NOW],
  },
  {
    label: "ok with durability on matches Python bytes",
    initial: RICH_FIXTURE.replace("durability: off", "durability: on"),
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "ok preserves admitted non-ASCII comments",
    initial:
      "version: 1\n# caf\u00e9 note\nproviders:\n  - id: codex\n    status: exhausted\n    status_note: l\u00edmite\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "ok with --catalog flag ignored as in Python",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", NOW, "--catalog", "/nonexistent/cat.yaml"],
  },
  {
    label: "ok with exhausted provider having no extra keys",
    initial: "version: 1\nproviders:\n  - id: codex\n    status: exhausted\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "missing both positionals matches Python exit 2 stderr",
    expectFile: false,
    expectExit: 2,
    argv: () => [],
  },
  {
    label: "missing state positional matches Python exit 2 stderr",
    expectFile: false,
    expectExit: 2,
    argv: () => ["codex"],
  },
];

await test("Suite 2 differential status cases match Python byte-for-byte", (t) => {
  for (const tc of DIFF_CASES) {
    const dir = sandbox(t);
    const pyHome = join(dir, "py");
    const tsHome = join(dir, "ts");
    mkdirSync(pyHome, { recursive: true });
    mkdirSync(tsHome, { recursive: true });

    const setupTarget = (home: string): { argPath: string; realPath: string } => {
      const realPath =
        tc.useDefaultHome === true
          ? join(home, ".config/agent-orchestration/assets.yaml")
          : tc.symlink !== undefined
            ? join(home, "target/real-assets.yaml")
            : join(home, "sub/assets.yaml");
      const argPath = tc.symlink !== undefined ? join(home, "link/assets.yaml") : realPath;
      if (tc.symlink !== undefined) {
        mkdirSync(dirname(argPath), { recursive: true });
        mkdirSync(dirname(realPath), { recursive: true });
        symlinkSync(realPath, argPath);
      }
      if (tc.initial !== undefined) {
        mkdirSync(dirname(realPath), { recursive: true });
        writeFileSync(realPath, tc.initial, {
          encoding: "utf8",
          mode: tc.initialMode ?? 0o600,
        });
      }
      return { argPath, realPath };
    };

    const pyTarget = setupTarget(pyHome);
    const tsTarget = setupTarget(tsHome);
    const pyEnv = makeEnv(
      pyHome,
      tc.useEnvAssets === true ? { AGENT_ORCHESTRATION_ASSETS: pyTarget.argPath } : undefined,
    );
    const tsEnv = makeEnv(
      tsHome,
      tc.useEnvAssets === true ? { AGENT_ORCHESTRATION_ASSETS: tsTarget.argPath } : undefined,
    );
    const pyArgs = tc.argv(pyTarget.argPath);
    const tsArgs = tc.argv(tsTarget.argPath);

    const pyRes = runPythonStatus(pyArgs, pyEnv);
    const tsRes = runStatusCommand(tsArgs, { env: tsEnv, home: tsHome });

    assert.equal(
      tsRes.status,
      "handled",
      `${tc.label}: expected handled, got ${JSON.stringify(tsRes)}`,
    );
    assert.equal(tsRes.exitCode, tc.expectExit ?? 0, `${tc.label}: exitCode`);
    assert.equal(tsRes.exitCode, pyRes.exitCode, `${tc.label}: exitCode vs Python`);
    assert.equal(tsRes.stdout, pyRes.stdout, `${tc.label}: stdout vs Python`);
    assert.equal(tsRes.stderr, pyRes.stderr, `${tc.label}: stderr vs Python`);

    if (tc.expectFile !== false) {
      assert.equal(existsSync(pyTarget.realPath), true, `${tc.label}: py target exists`);
      assert.equal(existsSync(tsTarget.realPath), true, `${tc.label}: ts target exists`);
      if (tc.symlink !== undefined) {
        assert.equal(lstatSync(tsTarget.argPath).isSymbolicLink(), true, `${tc.label}: link kept`);
      }
      assert.deepEqual(
        readFileSync(tsTarget.realPath),
        readFileSync(pyTarget.realPath),
        `${tc.label}: bytes vs Python`,
      );
      assert.equal(modeOf(tsTarget.realPath), 0o600, `${tc.label}: mode 0600`);
      assert.equal(modeOf(pyTarget.realPath), 0o600, `${tc.label}: py mode 0600`);
    }
  }
});

const DEFER_CASES: readonly {
  readonly label: string;
  readonly initial?: string;
  readonly argv: (file: string) => string[];
}[] = [
  {
    label: "BOM at start",
    initial: "\ufeffversion: 1\nproviders:\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "CRLF line endings",
    initial: "version: 1\r\nproviders:\r\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "flow-style providers []",
    initial: "version: 1\nproviders: []\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "flow-style providers list",
    initial: "version: 1\nproviders: [{id: codex, status: ok}]\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "multi-line flow followups",
    initial: "version: 1\nproviders:\nfollowups: [\n  {id: f1}\n]\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "YAML anchor",
    initial: "version: 1\nproviders:\n  - id: codex\n    tags: &a [fast]\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "harnesses overlay",
    initial: "version: 1\nharnesses: {}\nproviders:\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "duplicate provider id",
    initial: "version: 1\nproviders:\n  - id: codex\n  - id: codex\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "--idempotency-key defers before lock K",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", NOW, "--idempotency-key", "k1"],
  },
  {
    label: "--help defers",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--help"],
  },
  {
    label: "unknown flag defers",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--bogus"],
  },
  {
    label: "empty --assets defers",
    initial: RICH_FIXTURE,
    argv: () => ["alpha", "ok", "--assets", ""],
  },
  {
    label: "invalid state choice defers",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "exhausted", "--assets", f, "--now", NOW],
  },
  {
    label: "repeated --now defers",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", NOW, "--now", NOW],
  },
  {
    label: "unparseable --now defers",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", "not-a-timestamp"],
  },
  {
    label: "flag value starting with dash defers",
    initial: RICH_FIXTURE,
    argv: () => ["alpha", "ok", "--assets", "-bad", "--now", NOW],
  },
  {
    label: "quoted provider id defers before lock K",
    initial: 'version: 1\nproviders:\n  - id: "codex"\n    status: ok\n',
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "provider id in second key position defers before lock K",
    initial: "version: 1\nproviders:\n  - status: ok\n    id: codex\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "unindented providers list defers before lock K",
    initial: "version: 1\nproviders:\n- id: codex\n  status: ok\n",
    argv: (f) => ["codex", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "duplicate providers key defers before lock K",
    initial: "version: 1\nproviders:\n  - id: alpha\nproviders:\n  - id: beta\n",
    argv: (f) => ["beta", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "casefold-expanding provider name on existing file defers before lock K",
    initial: "version: 1\nproviders:\n  - id: ss\n    status: ok\n",
    argv: (f) => ["\u00df", "ok", "--assets", f, "--now", NOW],
  },
  {
    label: "non-ASCII Unicode digits in --now defer",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", "2026-12-25T05:06:07+\u0661\u0661:00"],
  },
  {
    label: "single-digit fractional seconds in --now defer",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", "2026-12-25T05:06:07.5+00:00"],
  },
  {
    label: "colonless timezone offset in --now defers",
    initial: RICH_FIXTURE,
    argv: (f) => ["alpha", "ok", "--assets", f, "--now", "2026-12-25T05:06:07+0200"],
  },
];

await test("deferred shapes return defer with unmutated argv and no lockfile", (t) => {
  for (const tc of DEFER_CASES) {
    const dir = sandbox(t);
    const file = join(dir, "assets.yaml");
    if (tc.initial !== undefined) writeFileSync(file, tc.initial, "utf8");
    const argv = tc.argv(file);
    const argvCopy = [...argv];
    const res = runStatusCommand(argv, { env: makeEnv(dir), home: dir });
    assert.equal(res.status, "defer", `${tc.label}: expected defer, got ${JSON.stringify(res)}`);
    assert.deepEqual(argv, argvCopy, `${tc.label}: argv mutated`);
    assert.equal(
      existsSync(assetsLockPath(resolveAssetsTarget(file))),
      false,
      `${tc.label}: lockfile must not exist`,
    );
    const entries = readdirSync(dir);
    assert.equal(
      entries.some((name) => name.includes(".lock.sqlite")),
      false,
      `${tc.label}: no sqlite lock created`,
    );
    if (tc.initial !== undefined) {
      assert.equal(readFileSync(file, "utf8"), tc.initial, `${tc.label}: file unchanged`);
    }
  }
});

await test("lock K timeout prints single action line and exits 1", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, RICH_FIXTURE, "utf8");
  const real = resolveAssetsTarget(file);
  const argv = ["alpha", "ok", "--assets", file, "--now", NOW];

  withAssetsLock(real, () => {
    const res = runStatusCommand(argv, {
      env: makeEnv(dir),
      home: dir,
      wait: { timeout: 60, min: 10, max: 20 },
    });
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 1);
    assert.equal(res.stderr, "");
    assert.equal(
      res.stdout,
      `action: another orch call is changing ${real}; rerun orch.py status alpha ok --assets ${file} --now ${NOW} when it finishes\n`,
    );
  });
  assert.equal(readFileSync(file, "utf8"), RICH_FIXTURE);
});

await test("three failed check attempts print single action line and exit 1", (t) => {
  const dir = sandbox(t);
  const file = join(dir, "assets.yaml");
  writeFileSync(file, RICH_FIXTURE, "utf8");
  const real = resolveAssetsTarget(file);
  const argv = ["alpha", "ok", "--assets", file, "--now", NOW];

  let count = 0;
  const res = runStatusCommand(argv, {
    env: makeEnv(dir),
    home: dir,
    hooks: {
      afterStage: () => {
        count++;
        writeFileSync(file, `${RICH_FIXTURE}# external ${count}\n`, "utf8");
      },
    },
  });
  assert.equal(count, 3);
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 1);
  assert.equal(res.stderr, "");
  assert.equal(
    res.stdout,
    `action: another orch call is changing ${real}; rerun orch.py status alpha ok --assets ${file} --now ${NOW} when it finishes\n`,
  );
  assert.equal(readFileSync(file, "utf8"), `${RICH_FIXTURE}# external 3\n`);
});

await test("honors preferences.daemon.durability on and off", (t) => {
  for (const [setting, expected] of [
    ["on", true],
    ["off", false],
  ] as const) {
    const dir = sandbox(t);
    const file = join(dir, "assets.yaml");
    writeFileSync(file, RICH_FIXTURE.replace("durability: off", `durability: ${setting}`), "utf8");

    const base = nodeAssetsFileOps();
    const seenDurability: boolean[] = [];
    let fsyncDirs = 0;
    const ops: Partial<AssetsFileOps> = {
      writeStaged: (d, bytes, durability) => {
        seenDurability.push(durability);
        return base.writeStaged(d, bytes, durability);
      },
      fsyncDir: (d) => {
        fsyncDirs++;
        base.fsyncDir(d);
      },
    };
    const res = runStatusCommand(["alpha", "ok", "--assets", file, "--now", NOW], {
      env: makeEnv(dir),
      home: dir,
      ops,
    });
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 0);
    assert.deepEqual(seenDurability, [expected]);
    assert.equal(fsyncDirs, expected ? 1 : 0);
  }
});

// Another process holds lock K, rewrites the file once the writer passed preflight, then releases.
async function rewriteUnderLock(t: TestContext, target: string, next: string, marker: string) {
  const code = `
    import { existsSync, writeFileSync } from "node:fs";
    import { withAssetsLock } from ${JSON.stringify(new URL("./lock.ts", import.meta.url).href)};
    const [target, next, marker] = process.argv.slice(1);
    const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    withAssetsLock(target, () => {
      process.stdout.write("held");
      for (let i = 0; i < 2000 && !existsSync(marker); i++) nap(5);
      nap(200);
      writeFileSync(target, next);
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, target, next, marker], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  await once(child.stdout, "data");
}

function opsMarking(marker: string): AssetsFileOps {
  const base = nodeAssetsFileOps();
  return {
    ...base,
    readFile: (path) => {
      const snap = base.readFile(path);
      writeFileSync(marker, "");
      return snap;
    },
  };
}

await test("status answers an unsupported shape found under lock K with a rerun action", async (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  writeFileSync(file, RICH_FIXTURE, { mode: 0o600 });
  const unsupported = `\ufeff${RICH_FIXTURE}`;
  const marker = join(home, "preflight-read");
  await rewriteUnderLock(t, resolveAssetsTarget(file), unsupported, marker);
  const argv = ["alpha", "ok", "--assets", file, "--now", NOW];

  const res = runStatusCommand(argv, { env: makeEnv(home), home, ops: opsMarking(marker) });

  assert.equal(res.status, "handled", JSON.stringify(res));
  assert.equal(res.exitCode, 1);
  assert.equal(
    res.stdout,
    `action: assets changed during write; rerun orch.py status ${argv.join(" ")}\n`,
  );
  assert.equal(readFileSync(file, "utf8"), unsupported);
});
