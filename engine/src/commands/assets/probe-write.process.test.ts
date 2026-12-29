// Differential and regression tests for the production probe writer (#618).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { assetsLockPath, withAssetsLock } from "./lock.ts";
import { runLiveProbeCommand as runProbeCommand } from "./probe-live.ts";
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

await test("unseen followup defers before Python stamps seen_at", (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  writeFileSync(file, UNSEEN_FOLLOWUP_ASSETS, { mode: 0o600 });
  const args = ["--assets", file, "--now", NOW];
  const env = makeEnv(home);
  assert.equal(runProbeCommand(args, { env, home }).status, "defer");
  assert.equal(readFileSync(file, "utf8"), UNSEEN_FOLLOWUP_ASSETS);
  const result = runPythonProbe(args, env);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(readFileSync(file, "utf8").includes("seen_at:"));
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
  const unsupported = EXPIRED_PROVIDER_ASSETS.replace("providers:", '"providers":');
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

await test("a fractional offset cancels exactly at provider, group and model expiry", (t) => {
  const due = "2026-12-25T12:00:30.000006+00:00:30.000005";
  const assets = EXPIRED_GROUP_ASSETS.replaceAll("2026-12-25T11:00:00+00:00", due)
    .replace("2026-12-25T10:30:00+00:00", due)
    .replace("2026-12-26T10:30:00+00:00", "2026-W52-5T12:00:00.000002Z");
  assertMatchesPython(t, assets, (f) => ["--assets", f, "--now", "20261225T120000.000001Z"]);
});

for (const suffix of ["ZZ", "Z+00:00"]) {
  await test("probe preserves a lockout with a stray Z before " + suffix.slice(1), (t) => {
    const initial = EXPIRED_PROVIDER_ASSETS.replaceAll(
      "2026-12-25T10:00:00+00:00",
      "2025-01-01T00:00:00" + suffix,
    );
    assertMatchesPython(t, initial, (f) => ["--assets", f, "--now", "2026-01-01T10:00:00+00:00"]);
  });
}
