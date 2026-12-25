// Differential and unit tests for K6 native `probe` assets writer (#618).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { runProbeCommand, type ProbeSample } from "./entry.ts";
import { assetsLockPath, withAssetsLock } from "./lock.ts";
import { nodeAssetsFileOps, resolveAssetsTarget, type AssetsFileOps } from "./transaction.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";

function sandbox(t: TestContext): string {
  const base = process.env.TMPDIR ?? "/dev/shm";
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
        // Simulate a concurrent writer updating manual-beta right after preflight read.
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

await test("injected account sample merges into fresh under-lock provider", (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  const initial = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: manual-alpha",
    "    status: ok",
    "  - id: manual-beta",
    "    status: ok",
    "",
  ].join("\n");
  writeFileSync(file, initial, { mode: 0o600 });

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
          .replace("  - id: manual-beta\n    status: ok", "  - id: manual-beta\n    status: low");
        writeFileSync(path, updated, { mode: 0o600 });
      }
      return snap;
    },
  };

  const samples = new Map<string, ProbeSample>([
    [
      "manual-alpha",
      {
        used_percent: 91,
        window: "5h",
        resets_at: "2026-12-25T15:00:00+00:00",
      },
    ],
  ]);

  const res = runProbeCommand(["--assets", file, "--now", NOW], {
    env: makeEnv(home),
    home,
    ops,
    samples,
  });

  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 3);
  const finalText = readFileSync(file, "utf8");
  assert.ok(finalText.includes("status: low"));
  assert.ok(finalText.includes("used_percent: 91"));
  assert.ok(finalText.includes("window: 5h"));
  assert.ok(finalText.includes("resets_at: 2026-12-25T15:00:00+00:00"));
  assert.ok(finalText.includes("manual-beta\n    status: low"));
  assert.ok(res.stdout.includes("manual-alpha: low (91% of 5h, resets 2026-12-25T15:00:00+00:00)"));
});

await test("injected sample preserves live error exhaustion when probe shows no recovery", (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  const initial = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: manual-alpha",
    "    status: exhausted",
    "    used_percent: 50",
    "    window: 5h",
    "    exhausted_until: 2026-12-25T18:00:00+00:00",
    "    resets_at: 2026-12-25T15:00:00+00:00",
    "    status_note: 429 burst",
    "",
  ].join("\n");
  writeFileSync(file, initial, { mode: 0o600 });

  const samples = new Map<string, ProbeSample>([
    [
      "manual-alpha",
      {
        used_percent: 55,
        window: "5h",
        resets_at: "2026-12-25T15:00:00+00:00",
      },
    ],
  ]);

  const res = runProbeCommand(["--assets", file, "--now", NOW], {
    env: makeEnv(home),
    home,
    samples,
  });

  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 4);
  const finalText = readFileSync(file, "utf8");
  assert.ok(finalText.includes("status: exhausted"));
  assert.ok(finalText.includes("exhausted_until: 2026-12-25T18:00:00+00:00"));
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
