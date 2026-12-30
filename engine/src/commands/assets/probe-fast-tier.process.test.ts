// CLI-level differential process tests for #3237 PR B: probe fast-tier detection & approved_fast parity.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const CLI = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const NOW = "2026-12-25T12:00:00+00:00";

function sandbox(
  t: TestContext,
  files: Readonly<Record<string, string>> = {},
  prefix = "ao-probe-ft-",
): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body, { mode: 0o600 });
  }
  return dir;
}

const baseEnv = (home: string): Record<string, string> => ({
  HOME: home,
  PATH: "/usr/bin:/bin",
  TMPDIR: home,
  TZ: "UTC",
  LC_ALL: "C.UTF-8",
  AO_LEDGER_CACHE: "0",
});

type RunOut = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  assets: string | undefined;
};

function runMode(
  mode: "python" | "ts" | "hybrid",
  dir: string,
  argv: readonly string[],
  assetsRel = "assets.yaml",
): RunOut {
  const cmd = mode === "python" ? "python3" : process.execPath;
  const args = mode === "python" ? [ORCH, "probe", ...argv] : [CLI, "probe", ...argv];
  const env: Record<string, string> =
    mode === "python"
      ? { ...baseEnv(dir), AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" }
      : mode === "ts"
        ? { ...baseEnv(dir), AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }
        : { ...baseEnv(dir), AO_ENGINE: "hybrid" };
  const out = spawnSync(cmd, args, { env, cwd: dir, encoding: "utf8" });
  const assetsFile = join(dir, assetsRel);
  return {
    exitCode: out.status,
    stdout: out.stdout,
    stderr: out.stderr,
    assets: existsSync(assetsFile) ? readFileSync(assetsFile, "utf8") : undefined,
  };
}

function assertCliParity(
  t: TestContext,
  files: Readonly<Record<string, string>>,
  argvFor: (dir: string) => readonly string[],
  label: string,
  prefix = "ao-probe-ft-",
): { py: RunOut; ts: RunOut; hybrid: RunOut } {
  const dirPy = sandbox(t, files, prefix);
  const dirTs = sandbox(t, files, prefix);
  const dirHy = sandbox(t, files, prefix);
  const py = runMode("python", dirPy, argvFor(dirPy));
  const ts = runMode("ts", dirTs, argvFor(dirTs));
  const hybrid = runMode("hybrid", dirHy, argvFor(dirHy));

  for (const [name, got] of [
    ["ts", ts],
    ["hybrid", hybrid],
  ] as const) {
    const dirGot = name === "ts" ? dirTs : dirHy;
    assert.equal(got.exitCode, py.exitCode, `${label} (${name}): exitCode`);
    assert.equal(
      got.stdout.replaceAll(dirGot, "<D>"),
      py.stdout.replaceAll(dirPy, "<D>"),
      `${label} (${name}): stdout`,
    );
    assert.equal(
      got.stderr.replaceAll(dirGot, "<D>"),
      py.stderr.replaceAll(dirPy, "<D>"),
      `${label} (${name}): stderr`,
    );
    assert.equal(
      got.assets?.replaceAll(dirGot, "<D>"),
      py.assets?.replaceAll(dirPy, "<D>"),
      `${label} (${name}): assets.yaml`,
    );
  }
  return { py, ts, hybrid };
}

const singleCodexAssets = (extra = "") =>
  [
    "updated: 2026-12-01T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    status: ok",
    "    probe:",
    "      kind: codex",
    "      codex_home: codex-home",
    extra,
  ]
    .filter((l) => l !== "")
    .join("\n") + "\n";

void test("F2: >10 restore actions save, truncate at 10 + rerun hint, and --full prints all", (t) => {
  const files: Record<string, string> = {};
  const lines = ["updated: 2026-12-01T00:00:00+00:00", "providers:"];
  for (let i = 1; i <= 12; i++) {
    const id = `cx-${String(i).padStart(2, "0")}`;
    lines.push(
      `  - id: ${id}`,
      "    status: ok",
      "    probe:",
      "      kind: codex",
      `      codex_home: home-${i}`,
    );
    files[`home-${i}/config.toml`] = 'service_tier = "priority"\n';
  }
  files["assets.yaml"] = lines.join("\n") + "\n";
  const compact = assertCliParity(
    t,
    files,
    (d) => ["--assets", join(d, "assets.yaml"), "--now", NOW, "--provider", "none"],
    "F2 compact",
  );
  assert.ok(compact.ts.stdout.includes("… 2 more (rerun with --full)"));

  const full = assertCliParity(
    t,
    files,
    (d) => ["--assets", join(d, "assets.yaml"), "--now", NOW, "--provider", "none", "--full"],
    "F2 full",
  );
  assert.ok(!full.ts.stdout.includes("rerun with --full"));
  assert.ok(full.ts.stdout.includes("home-12/config.toml"));
});

void test("F3: standard_service_tiers matches case-insensitively via Unicode casefold()", (t) => {
  const files: Record<string, string> = {
    "assets.yaml": singleCodexAssets(),
    "codex-home/config.toml": 'service_tier = "Straße"\n',
    "catalog.yaml":
      ["models: []", "quirks:", "  codex:", "    standard_service_tiers:", "      - STRASSE"].join(
        "\n",
      ) + "\n",
  };
  const { ts } = assertCliParity(
    t,
    files,
    (d) => [
      "--assets",
      join(d, "assets.yaml"),
      "--catalog",
      join(d, "catalog.yaml"),
      "--now",
      NOW,
      "--provider",
      "none",
    ],
    "F3 STRASSE vs Straße",
  );
  assert.ok(!ts.stdout.includes("restore "));
});

void test("F5: approved_fast with extra typo field or until: nonsense is discarded cleanly", (t) => {
  for (const [label, approval] of [
    [
      "extra typo field",
      [
        "preferences:",
        "  approved_fast:",
        "    - target: codex",
        "      until: 2026-12-20T00:00:00+00:00",
        "      typo: true",
      ].join("\n"),
    ],
    [
      "until: nonsense",
      ["preferences:", "  approved_fast:", "    - target: codex", "      until: nonsense"].join(
        "\n",
      ),
    ],
  ] as const) {
    const files: Record<string, string> = {
      "assets.yaml": singleCodexAssets(approval),
      "codex-home/config.toml": 'service_tier = "priority"\n',
    };
    const { ts } = assertCliParity(
      t,
      files,
      (d) => ["--assets", join(d, "assets.yaml"), "--now", NOW, "--provider", "none"],
      `F5 ${label}`,
    );
    assert.ok(ts.stdout.includes("unapproved fast tier for codex"));
  }
});

void test("F6: invalid whole-file TOML skips restore and prunes expired approved_fast", (t) => {
  const cases: readonly [string, string][] = [
    ["duplicate key in [other]", 'service_tier = "priority"\n[other]\nx = 1\nx = 2\n'],
    ["repeated [other] header", 'service_tier = "priority"\n[other]\n[other]\n'],
    ["incomplete assignment x =", 'service_tier = "priority"\n[other]\nx =\n'],
    ["dotted-key conflict", 'service_tier = "priority"\na = 1\na.b = 2\n'],
  ];
  for (const [label, toml] of cases) {
    const files: Record<string, string> = {
      "assets.yaml": singleCodexAssets(
        [
          "preferences:",
          "  approved_fast:",
          "    - target: codex",
          "      until: 2026-12-20T00:00:00+00:00",
        ].join("\n"),
      ),
      "codex-home/config.toml": toml,
    };
    const { ts } = assertCliParity(
      t,
      files,
      (d) => ["--assets", join(d, "assets.yaml"), "--now", NOW, "--provider", "none"],
      `F6 ${label}`,
    );
    assert.ok(!ts.stdout.includes("restore "));
    assert.ok(ts.stdout.includes("expired approval: approved_fast codex"));
  }
});

void test("F7: Unicode isprintable() keeps rápido unescaped and escapes literal tab", (t) => {
  const rapidoFiles: Record<string, string> = {
    "assets.yaml": singleCodexAssets(),
    "codex-home/config.toml":
      'profile = "rápido"\n[profiles."rápido"]\nservice_tier = "priority"\n',
  };
  const rapido = assertCliParity(
    t,
    rapidoFiles,
    (d) => ["--assets", join(d, "assets.yaml"), "--now", NOW, "--provider", "none"],
    "F7 rápido profile and HOME",
    "ao-probe-rápido-",
  );
  assert.ok(rapido.ts.stdout.includes("profiles.rápido.service_tier"));
  assert.ok(rapido.ts.stdout.includes("ao-probe-rápido-"));

  const tabFiles: Record<string, string> = {
    "assets.yaml": singleCodexAssets(),
    "codex-home/config.toml":
      "profile = 'fast\t1'\n[profiles.'fast\t1']\nservice_tier = 'priority'\n",
  };
  const tab = assertCliParity(
    t,
    tabFiles,
    (d) => ["--assets", join(d, "assets.yaml"), "--now", NOW, "--provider", "none"],
    "F7 literal tab in profile",
  );
  assert.ok(tab.ts.stdout.includes("profiles.fast\\t1.service_tier"));
});

const isTsDefer = (out: RunOut): boolean =>
  out.exitCode === 1 && out.stdout === "" && out.stderr.includes("is not ported to the engine");

void test("F6b: malformed/ambiguous TOML never recommends restoring in ts mode", (t) => {
  const cases: readonly [string, string][] = [
    ["garbage value", 'service_tier = "priority"\nx = garbage\n'],
    ["True bool", 'service_tier = "priority"\nweb = True\n'],
    ["two ints", 'service_tier = "priority"\nx = 1 2\n'],
    ["leading zero", 'service_tier = "priority"\nx = 01\n'],
    ["bad escape", 'service_tier = "priority"\nx = "\\q"\n'],
    ["double comma array", 'service_tier = "priority"\nx = [1,,2]\n'],
    ["dup inline table key", 'service_tier = "priority"\nx = {a=1,a=2}\n'],
    ["invalid date", 'service_tier = "priority"\nx = 2020-13-01\n'],
    ["dup bare vs quoted header", 'service_tier = "priority"\n[other]\n["other"]\n'],
    ["dup spaced header", 'service_tier = "priority"\n[a.b]\n[ a . b ]\n'],
    ["dotted then table", 'service_tier = "priority"\nfeatures.web = true\n[features]\n'],
    ["dup quoted slash header", 'service_tier = "priority"\n[projects."/a"]\n[projects.\'/a\']\n'],
    ["trailing dot header", 'service_tier = "priority"\n[a.]\n'],
    ["double dot header", 'service_tier = "priority"\n[a..b]\n'],
    ["space in header", 'service_tier = "priority"\n[a b]\n'],
    ["non-ascii bare header", 'service_tier = "priority"\n[é]\n'],
    ["leading BOM", '\uFEFFservice_tier = "priority"\n'],
    ["lone CR", 'service_tier = "priority"\r[other]\n'],
    ["NBSP", 'service_tier = "priority"\n\u00A0x = 1\n'],
    ["control char in comment", 'service_tier = "priority" # \x07\n'],
  ];
  for (const [label, toml] of cases) {
    const files: Record<string, string> = {
      "assets.yaml": singleCodexAssets(),
      "codex-home/config.toml": toml,
    };
    const dirPy = sandbox(t, files);
    const dirTs = sandbox(t, files);
    const dirHy = sandbox(t, files);
    const argv = (d: string) => [
      "--assets",
      join(d, "assets.yaml"),
      "--now",
      NOW,
      "--provider",
      "none",
    ];
    const py = runMode("python", dirPy, argv(dirPy));
    const ts = runMode("ts", dirTs, argv(dirTs));
    const hy = runMode("hybrid", dirHy, argv(dirHy));
    assert.ok(!ts.stdout.includes("restore "), `F6b ${label} (ts): must not recommend restore`);
    if (isTsDefer(ts)) {
      assert.equal(ts.assets, files["assets.yaml"], `F6b ${label} (ts): zero writes on defer`);
    } else {
      assert.equal(ts.exitCode, py.exitCode, `F6b ${label} (ts): exitCode`);
      assert.equal(
        ts.stdout.replaceAll(dirTs, "<D>"),
        py.stdout.replaceAll(dirPy, "<D>"),
        `F6b ${label} (ts): stdout`,
      );
      assert.equal(ts.assets, py.assets, `F6b ${label} (ts): assets.yaml`);
    }
    assert.equal(hy.exitCode, py.exitCode, `F6b ${label} (hybrid): exitCode`);
    assert.equal(
      hy.stdout.replaceAll(dirHy, "<D>"),
      py.stdout.replaceAll(dirPy, "<D>"),
      `F6b ${label} (hybrid): stdout`,
    );
  }
});

void test("F8: until: reset and until: next-reset defer cleanly in ts mode and match Python in hybrid", (t) => {
  for (const [label, until] of [
    ["reset", "reset"],
    ["reset:5h", "reset:5h"],
    ["next-reset without bound", "next-reset"],
  ] as const) {
    const files: Record<string, string> = {
      "assets.yaml": singleCodexAssets(
        ["preferences:", "  approved_fast:", "    - target: codex", `      until: ${until}`].join(
          "\n",
        ),
      ),
      "codex-home/config.toml": 'service_tier = "priority"\n',
    };
    const dirPy = sandbox(t, files);
    const dirTs = sandbox(t, files);
    const dirHy = sandbox(t, files);
    const argv = (d: string) => [
      "--assets",
      join(d, "assets.yaml"),
      "--now",
      NOW,
      "--provider",
      "none",
    ];
    const py = runMode("python", dirPy, argv(dirPy));
    const ts = runMode("ts", dirTs, argv(dirTs));
    const hy = runMode("hybrid", dirHy, argv(dirHy));
    assert.ok(
      isTsDefer(ts),
      `F8 ${label} (ts): must defer cleanly, got ${ts.exitCode}: ${ts.stderr}`,
    );
    assert.equal(ts.assets, files["assets.yaml"], `F8 ${label} (ts): zero writes on defer`);
    assert.equal(hy.exitCode, py.exitCode, `F8 ${label} (hybrid): exitCode`);
    assert.equal(
      hy.stdout.replaceAll(dirHy, "<D>"),
      py.stdout.replaceAll(dirPy, "<D>"),
      `F8 ${label} (hybrid): stdout`,
    );
  }
});

void test("F9: valid non-canonical ISO timestamps defer cleanly in ts mode instead of discarding", (t) => {
  for (const until of [
    "2026-12-20T00:00:00.123456Z",
    "2026-12-20T00:00:00+0000",
    "2026-12-20T00:00:00+00",
    "2026-12-20T00+00:00",
    "2026-12-20T000000+00:00",
    "2026-W51-7T00:00:00+00:00",
    "2026-12-20T24:00:00+00:00",
  ]) {
    const files: Record<string, string> = {
      "assets.yaml": singleCodexAssets(
        ["preferences:", "  approved_fast:", "    - target: codex", `      until: "${until}"`].join(
          "\n",
        ),
      ),
      "codex-home/config.toml": 'service_tier = "priority"\n',
    };
    const dirPy = sandbox(t, files);
    const dirTs = sandbox(t, files);
    const argv = (d: string) => [
      "--assets",
      join(d, "assets.yaml"),
      "--now",
      NOW,
      "--provider",
      "none",
    ];
    const py = runMode("python", dirPy, argv(dirPy));
    const ts = runMode("ts", dirTs, argv(dirTs));
    assert.ok(
      isTsDefer(ts),
      `F9 ${until} (ts): must defer (py=${py.exitCode}), got ${ts.exitCode}: ${ts.stderr}`,
    );
    assert.equal(ts.assets, files["assets.yaml"], `F9 ${until} (ts): zero writes on defer`);
  }
});
