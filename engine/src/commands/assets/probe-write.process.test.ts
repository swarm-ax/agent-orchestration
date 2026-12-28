// Differential and unit tests for K6 native `probe` assets writer (#618).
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
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { runProbeCommand } from "./entry-k6.ts";
import { assetsLockPath, withAssetsLock } from "./lock.ts";
import { nodeAssetsFileOps, resolveAssetsTarget, type AssetsFileOps } from "./transaction.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";

function sandbox(t: TestContext): string {
  const base =
    [process.env.TMPDIR, process.env.TMP, process.env.TEMP].find(
      (value) => value !== undefined && value !== "",
    ) ?? "/tmp";
  const dir = mkdtempSync(join(base, "ao-k6-probe-"));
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

function runPythonProbe(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync("python3", [ORCH_PY, "probe", ...args], {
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

function assertMatchesPython(
  t: TestContext,
  initial: string,
  argvFor: (file: string) => string[],
  options?: { readonly initialMode?: number; readonly label?: string },
): void {
  const pyHome = sandbox(t);
  const enHome = sandbox(t);
  const pyFile = join(pyHome, "assets.yaml");
  const enFile = join(enHome, "assets.yaml");
  writeFileSync(pyFile, initial, { mode: options?.initialMode ?? 0o600 });
  writeFileSync(enFile, initial, { mode: options?.initialMode ?? 0o600 });

  const pyRes = runPythonProbe(argvFor(pyFile), makeEnv(pyHome));
  const enRes = runProbeCommand(argvFor(enFile), { env: makeEnv(enHome), home: enHome });

  assert.equal(enRes.status, "handled", `${options?.label ?? "case"}: expected handled`);
  assert.equal(enRes.exitCode, pyRes.exitCode, `${options?.label ?? "case"}: exitCode`);
  assert.equal(enRes.stdout, pyRes.stdout, `${options?.label ?? "case"}: stdout`);
  assert.equal(
    readFileSync(enFile, "utf8"),
    readFileSync(pyFile, "utf8"),
    `${options?.label ?? "case"}: bytes`,
  );
  assert.equal(modeOf(enFile), modeOf(pyFile), `${options?.label ?? "case"}: mode`);
}

const OK_MANUAL_ASSETS = [
  "# Header comment",
  "version: 1",
  "updated: 2026-12-24T00:00:00+00:00 # keep note",
  "preferences:",
  "  daemon:",
  "    durability: off",
  "providers:",
  "  - id: manual-alpha # inline",
  "    status: ok",
  "    custom_key: preserve-me",
  "",
].join("\n");

const EXPIRED_PROVIDER_ASSETS = [
  "# Top comment",
  "version: 1",
  "updated: 2026-12-24T00:00:00+00:00",
  "providers:",
  "  - id: manual-alpha",
  "    status: exhausted",
  "    exhausted_until: 2026-12-25T10:00:00+00:00",
  "    status_note: rate limit hit",
  "    unparsed: raw error",
  "    resets_at: 2026-12-25T10:00:00+00:00",
  "    custom_key: stay",
  "  - id: manual-beta",
  "    status: exhausted",
  "    exhausted_until: 2026-12-26T10:00:00+00:00",
  "    status_note: still locked",
  "",
].join("\n");

const EXPIRED_GROUP_ASSETS = [
  "version: 1",
  "updated: 2026-12-24T00:00:00+00:00",
  "providers:",
  "  - id: manual-pool",
  "    status: exhausted",
  "    exhausted_until: 2026-12-25T11:00:00+00:00",
  "    groups:",
  "      - name: g1",
  "        models: [m1, m2]",
  "        status: exhausted",
  "        exhausted_until: 2026-12-25T11:00:00+00:00",
  "        status_note: cap hit",
  "        unparsed: raw",
  "        resets_at: 2026-12-25T11:00:00+00:00",
  "      - name: g2",
  "        models: [m3]",
  "        status: ok",
  "        exhausted_models:",
  "          m3: 2026-12-25T10:30:00+00:00",
  "          m4: 2026-12-26T10:30:00+00:00",
  "      - name: carrier-old",
  "        models: [m5]",
  "        exhausted_models:",
  "          m5: 2026-12-25T09:00:00+00:00",
  "",
].join("\n");

const UNSEEN_FOLLOWUP_ASSETS = [
  "version: 1",
  "updated: 2026-12-24T00:00:00+00:00",
  "providers:",
  "  - id: manual-alpha",
  "    status: ok",
  "followups:",
  "  - kind: resume",
  "    ref: manual-alpha",
  "    needs: check reset",
  "",
].join("\n");

const TWELVE_EXPIRED_ASSETS = [
  "version: 1",
  "updated: 2026-12-24T00:00:00+00:00",
  "providers:",
  ...Array.from({ length: 12 }, (_, i) => [
    `  - id: manual-p${String(i + 1).padStart(2, "0")}`,
    "    status: exhausted",
    "    exhausted_until: 2026-12-25T10:00:00+00:00",
  ]).flat(),
  "",
].join("\n");

await test("differential: ok manual provider makes no write and matches Python", (t) => {
  assertMatchesPython(t, OK_MANUAL_ASSETS, (f) => ["--assets", f, "--now", NOW], {
    label: "ok-manual",
  });
});

await test("differential: clears expired provider lockout and preserves unexpired", (t) => {
  assertMatchesPython(t, EXPIRED_PROVIDER_ASSETS, (f) => ["--assets", f, "--now", NOW], {
    label: "expired-provider",
  });
});

await test("differential: clears expired group lockout and individual model locks", (t) => {
  assertMatchesPython(t, EXPIRED_GROUP_ASSETS, (f) => ["--assets", f, "--now", NOW], {
    label: "expired-group",
  });
});

await test("differential: stamps unseen followup seen_at via K2c editFollowups", (t) => {
  assertMatchesPython(t, UNSEEN_FOLLOWUP_ASSETS, (f) => ["--assets", f, "--now", NOW], {
    label: "unseen-followup",
  });
});

await test("differential: --provider and --full flags match Python", (t) => {
  assertMatchesPython(
    t,
    EXPIRED_PROVIDER_ASSETS,
    (f) => ["--assets", f, "--now", NOW, "--provider", "manual-alpha", "--full"],
    { label: "provider-and-full" },
  );
});

await test("N1 regression: expired provider with statusless partitioned group becomes ok", (t) => {
  const content = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: manual-part",
    "    status: exhausted",
    "    exhausted_until: 2026-12-25T10:00:00+00:00",
    "    groups:",
    "      - name: a",
    "        models: [m1]",
    "        window: weekly",
    "",
  ].join("\n");
  assertMatchesPython(t, content, (f) => ["--assets", f, "--now", NOW], { label: "n1-statusless" });
});

await test("N2 regression: expired provider with still-exhausted group matches key order", (t) => {
  const content = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: manual-part",
    "    status: exhausted",
    "    exhausted_until: 2026-12-25T10:00:00+00:00",
    "    groups:",
    "      - name: a",
    "        models: [m1]",
    "        window: weekly",
    "        status: exhausted",
    "        exhausted_until: 2026-12-26T10:00:00+00:00",
    "",
  ].join("\n");
  assertMatchesPython(t, content, (f) => ["--assets", f, "--now", NOW], { label: "n2-key-order" });
});

await test("F1 regression: expired provider with only unprobed group matches Python", (t) => {
  const content = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: manual-part",
    "    status: exhausted",
    "    exhausted_until: 2026-12-25T10:00:00+00:00",
    "    groups:",
    "      - name: g0",
    "        models: [m0]",
    "        window: weekly",
    "        policy: avoid",
    "        unprobed: true",
    "",
  ].join("\n");
  assertMatchesPython(t, content, (f) => ["--assets", f, "--now", NOW], { label: "f1-unprobed" });
});

await test("F5 regression: expired lockout output caps at 10 lines matching Python", (t) => {
  assertMatchesPython(t, TWELVE_EXPIRED_ASSETS, (f) => ["--assets", f, "--now", NOW], {
    label: "f5-capped",
  });
  assertMatchesPython(t, TWELVE_EXPIRED_ASSETS, (f) => ["--assets", f, "--now", NOW, "--full"], {
    label: "f5-full",
  });
});

await test("under-lock recomputation survives concurrent update to another provider", (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  writeFileSync(file, EXPIRED_PROVIDER_ASSETS, { mode: 0o600 });

  const baseOps = nodeAssetsFileOps();
  let injected = false;
  const ops: AssetsFileOps = {
    ...baseOps,
    readFile: (path) => {
      const snap = baseOps.readFile(path);
      if (!injected && snap !== undefined && path === resolveAssetsTarget(file)) {
        injected = true;
        const updated = snap.bytes
          .toString("utf8")
          .replace("status_note: still locked", "status_note: concurrent-exhaust-update");
        writeFileSync(path, updated, { mode: 0o600 });
      }
      return snap;
    },
  };

  const res = runProbeCommand(["--assets", file, "--now", NOW], {
    env: makeEnv(home),
    home,
    ops,
  });

  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
  const finalText = readFileSync(file, "utf8");
  assert.ok(finalText.indexOf("manual-alpha") < finalText.indexOf("status: ok"));
  assert.ok(finalText.includes("status_note: concurrent-exhaust-update"));
});

await test("F1-F4 and F6 regressions: defer before lock K without creating lockfile", (t) => {
  const cases: ReadonlyArray<{
    label: string;
    content: string;
    argv: (f: string) => string[];
    env?: Record<string, string>;
    setup?: (home: string) => void;
    checkPython?: (pyRes: { exitCode: number; stdout: string }, pyFile: string) => void;
  }> = [
    {
      label: "F1 CODEX_THREAD_ID",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--assets", f, "--now", NOW],
      env: { CODEX_THREAD_ID: "codex-thread-1" },
    },
    {
      label: "F1 AGENT_ORCHESTRATION_HARNESS=codex",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--assets", f, "--now", NOW],
      env: { AGENT_ORCHESTRATION_HARNESS: "codex" },
    },
    {
      label: "F2 invalid group used_percent",
      content: [
        "version: 1",
        "providers:",
        "  - id: manual-alpha",
        "    groups:",
        "      - name: g1",
        "        used_percent: banana",
        "        models: [m1]",
        "",
      ].join("\n"),
      argv: (f) => ["--assets", f, "--now", NOW],
      checkPython: (pyRes) => assert.equal(pyRes.exitCode, 1),
    },
    {
      label: "F2 invalid group models element",
      content: [
        "version: 1",
        "providers:",
        "  - id: manual-alpha",
        "    groups:",
        "      - name: g1",
        "        models: [m1, 42]",
        "",
      ].join("\n"),
      argv: (f) => ["--assets", f, "--now", NOW],
      checkPython: (pyRes) => assert.equal(pyRes.exitCode, 1),
    },
    {
      label: "F3 codex config.toml fast tier",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--assets", f, "--now", NOW],
      setup: (home) => {
        const dir = join(home, ".codex");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "config.toml"), 'service_tier = "fast"\n', "utf8");
      },
    },
    {
      label: "F3 claude settings.json fastMode",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--assets", f, "--now", NOW],
      setup: (home) => {
        const dir = join(home, ".claude");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "settings.json"), '{"fastMode": true}\n', "utf8");
      },
    },
    {
      label: "F3 pool probe.config_dir",
      content: [
        "version: 1",
        "providers:",
        "  - id: manual-alpha",
        "    policy: avoid",
        "    probe:",
        "      config_dir: /tmp/custom-claude",
        "",
      ].join("\n"),
      argv: (f) => ["--assets", f, "--now", NOW],
    },
    {
      label: "F3 pool probe.codex_home",
      content: [
        "version: 1",
        "providers:",
        "  - id: manual-alpha",
        "    policy: avoid",
        "    probe:",
        "      codex_home: /tmp/custom-codex",
        "",
      ].join("\n"),
      argv: (f) => ["--assets", f, "--now", NOW],
    },
    {
      label: "F4 potentially ready followup",
      content: [
        "version: 1",
        "providers:",
        "  - id: manual-alpha",
        "    status: ok",
        "followups:",
        "  - kind: review",
        "    ref: pr-1",
        "    needs: any",
        "",
      ].join("\n"),
      argv: (f) => ["--assets", f, "--now", NOW],
    },
    {
      label: "F6 missing --provider target",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--assets", f, "--now", NOW, "--provider", "absent-pool"],
    },
  ];

  for (const c of cases) {
    const home = sandbox(t);
    const file = join(home, "assets.yaml");
    writeFileSync(file, c.content, { mode: 0o600 });
    c.setup?.(home);
    const argv = c.argv(file);
    const snapshotArgv = [...argv];
    const env = makeEnv(home, c.env);

    if (c.checkPython !== undefined) {
      const pyHome = sandbox(t);
      const pyFile = join(pyHome, "assets.yaml");
      writeFileSync(pyFile, c.content, { mode: 0o600 });
      c.checkPython(runPythonProbe(c.argv(pyFile), makeEnv(pyHome, c.env)), pyFile);
    }

    const res = runProbeCommand(argv, { env, home });
    assert.equal(res.status, "defer", `${c.label}: expected defer`);
    assert.deepEqual(argv, snapshotArgv, `${c.label}: argv mutated`);
    assert.deepEqual(
      readdirSync(home).filter((n) => n.includes(".lock")),
      [],
      `${c.label}: lockfile created`,
    );
    assert.equal(readFileSync(file, "utf8"), c.content, `${c.label}: file modified`);
  }
});

await test("defer-before-lock leaves argv unmutated, zero output, and creates no lockfile", (t) => {
  const deferCases: ReadonlyArray<{
    label: string;
    content?: string;
    argv: (f: string) => string[];
  }> = [
    {
      label: "--init",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--init", "--assets", f, "--now", NOW],
    },
    {
      label: "--fresh",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--fresh", "--assets", f, "--now", NOW],
    },
    {
      label: "--capabilities",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--capabilities", "--assets", f, "--now", NOW],
    },
    {
      label: "--idempotency-key",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--idempotency-key", "k1", "--assets", f, "--now", NOW],
    },
    {
      label: "--available",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--available", "claude:opus", "--assets", f, "--now", NOW],
    },
    {
      label: "--low-threshold",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--low-threshold", "80", "--assets", f, "--now", NOW],
    },
    {
      label: "invalid --now",
      content: OK_MANUAL_ASSETS,
      argv: (f) => ["--assets", f, "--now", "not-a-date"],
    },
    { label: "missing assets file", argv: (f) => ["--assets", f, "--now", NOW] },
    {
      label: "live probe required",
      content: "version: 1\nproviders:\n  - id: codex\n    status: ok\n",
      argv: (f) => ["--assets", f, "--now", NOW],
    },
    {
      label: "harnesses overlay",
      content: "version: 1\nharnesses: {}\nproviders:\n  - id: manual-alpha\n    status: ok\n",
      argv: (f) => ["--assets", f, "--now", NOW],
    },
    {
      label: "approved_fast present",
      content:
        "version: 1\npreferences:\n  approved_fast:\n    - target: manual-alpha\n      until: 2026-12-26T00:00:00+00:00\nproviders:\n  - id: manual-alpha\n    status: ok\n",
      argv: (f) => ["--assets", f, "--now", NOW],
    },
    {
      label: "BOM",
      content: "\ufeffversion: 1\nproviders:\n  - id: manual-alpha\n    status: ok\n",
      argv: (f) => ["--assets", f, "--now", NOW],
    },
    {
      label: "CR line ending",
      content: "version: 1\r\nproviders:\r\n  - id: manual-alpha\r\n    status: ok\r\n",
      argv: (f) => ["--assets", f, "--now", NOW],
    },
    {
      label: "flow providers",
      content: "version: 1\nproviders: [{id: manual-alpha}]\n",
      argv: (f) => ["--assets", f, "--now", NOW],
    },
  ];

  for (const c of deferCases) {
    const home = sandbox(t);
    const file = join(home, "assets.yaml");
    if (c.content !== undefined) writeFileSync(file, c.content, { mode: 0o600 });
    const argv = c.argv(file);
    const snapshotArgv = [...argv];

    const res = runProbeCommand(argv, { env: makeEnv(home), home });
    assert.equal(res.status, "defer", `${c.label}: expected defer`);
    assert.deepEqual(argv, snapshotArgv, `${c.label}: argv mutated`);
    assert.deepEqual(
      readdirSync(home).filter((n) => n.includes(".lock")),
      [],
      `${c.label}: lockfile created`,
    );
  }
});

await test("contention on lock K returns exit 1 with single action line", (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  writeFileSync(file, EXPIRED_PROVIDER_ASSETS, { mode: 0o600 });
  const target = resolveAssetsTarget(file);

  withAssetsLock(target, () => {
    const res = runProbeCommand(["--assets", file, "--now", NOW], {
      env: makeEnv(home),
      home,
      wait: { timeout: 20, min: 5, max: 10 },
    });
    assert.equal(res.status, "handled");
    assert.equal(res.exitCode, 1);
    assert.equal(res.stdout.trimEnd().split("\n").length, 1);
    assert.ok(res.stdout.startsWith("action: another orch call is changing "));
    assert.equal(existsSync(assetsLockPath(target)), true);
  });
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

await test("probe answers an unsupported shape found under lock K with a rerun action", async (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  writeFileSync(file, EXPIRED_PROVIDER_ASSETS, { mode: 0o600 });
  const unsupported = `\ufeff${EXPIRED_PROVIDER_ASSETS}`;
  const marker = join(home, "preflight-read");
  await rewriteUnderLock(t, resolveAssetsTarget(file), unsupported, marker);
  const argv = ["--assets", file, "--now", NOW];

  const res = runProbeCommand(argv, { env: makeEnv(home), home, ops: opsMarking(marker) });

  assert.equal(res.status, "handled", JSON.stringify(res));
  assert.equal(res.exitCode, 1);
  assert.equal(
    res.stdout,
    `action: assets changed during write; rerun orch.py probe ${argv.join(" ")}\n`,
  );
  assert.equal(readFileSync(file, "utf8"), unsupported);
});
