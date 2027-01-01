// Differential tests for #3237 PR B1: probe-toml.ts whole-document grammar and probe-accounts.ts wiring.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  readdirSync,
  symlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { hasFastTierDefault } from "./probe-accounts.ts";
import { fastTierDefaults } from "./probe-fast-tier.ts";
import { inspectCodexToml } from "./probe-toml.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const CLI = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const NOW = "2026-12-25T12:00:00+00:00";

function sandbox(
  t: TestContext,
  files: Readonly<Record<string, string>> = {},
  prefix = "ao-probe-toml-",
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
  CODEX_HOME: join(home, ".codex"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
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

function runMode(mode: "python" | "ts", dir: string, argv: readonly string[]): RunOut {
  const cmd = mode === "python" ? "python3" : process.execPath;
  const args = mode === "python" ? [ORCH, "probe", ...argv] : [CLI, "probe", ...argv];
  const env: Record<string, string> =
    mode === "python"
      ? { ...baseEnv(dir), AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" }
      : { ...baseEnv(dir), AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" };
  const out = spawnSync(cmd, args, { env, cwd: dir, encoding: "utf8" });
  const assetsFile = join(dir, "assets.yaml");
  return {
    exitCode: out.status,
    stdout: out.stdout,
    stderr: out.stderr,
    assets: existsSync(assetsFile) ? readFileSync(assetsFile, "utf8") : undefined,
  };
}

const isTsDefer = (out: RunOut): boolean =>
  out.exitCode === 1 && out.stdout === "" && out.stderr.includes("is not ported to the engine");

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

const expiredApproval = [
  "preferences:",
  "  approved_fast:",
  "    - target: codex",
  "      until: 2026-12-20T00:00:00+00:00",
].join("\n");

function checkCliCase(
  t: TestContext,
  label: string,
  toml: string,
  assetsExtra = "",
): { py: RunOut; ts: RunOut } {
  const files: Record<string, string> = {
    "assets.yaml": singleCodexAssets(assetsExtra),
    "codex-home/config.toml": toml,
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
  assert.equal(isTsDefer(ts), false, label);
  assert.equal(ts.exitCode, py.exitCode, `${label} (ts): exitCode`);
  assert.equal(
    ts.stdout.replaceAll(dirTs, "<D>"),
    py.stdout.replaceAll(dirPy, "<D>"),
    `${label} (ts): stdout`,
  );
  assert.equal(
    ts.stderr.replaceAll(dirTs, "<D>"),
    py.stderr.replaceAll(dirPy, "<D>"),
    `${label} (ts): stderr`,
  );
  assert.equal(
    ts.assets?.replaceAll(dirTs, "<D>"),
    py.assets?.replaceAll(dirPy, "<D>"),
    `${label} (ts): assets.yaml`,
  );
  return { py, ts };
}

void test("F6: invalid whole-file TOML skips restore and prunes expired approved_fast", (t) => {
  const cases: readonly [string, string][] = [
    ["duplicate key in [other]", 'service_tier = "priority"\n[other]\nx = 1\nx = 2\n'],
    ["repeated [other] header", 'service_tier = "priority"\n[other]\n[other]\n'],
    ["incomplete assignment x =", 'service_tier = "priority"\n[other]\nx =\n'],
    ["dotted-key conflict", 'service_tier = "priority"\na = 1\na.b = 2\n'],
  ];
  for (const [label, toml] of cases) {
    assert.deepEqual(inspectCodexToml(toml), { kind: "none" }, label);
    const { py, ts } = checkCliCase(t, `F6 ${label}`, toml, expiredApproval);
    assert.ok(!py.stdout.includes("restore "), `F6 ${label} (py): must not recommend restore`);

    assert.ok(
      ts.stdout.includes("expired approval: approved_fast codex"),
      `F6 ${label} (ts): expected expired approval prune`,
    );
  }
});

void test("F6a: implicit-table overwrite via ancestor header is caught as invalid", (t) => {
  const toml = 'service_tier = "priority"\n[a.b.c]\n[a]\nb = 1\n';
  assert.deepEqual(inspectCodexToml(toml), { kind: "none" });
  const { py } = checkCliCase(t, "F6a implicit-table overwrite", toml, expiredApproval);
  assert.ok(!py.stdout.includes("restore "));
});

void test("F6b: 20 malformed/ambiguous TOML shapes never recommend restoring in ts mode", (t) => {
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
    assert.equal(inspectCodexToml(toml).kind, "none", label);
    checkCliCase(t, `F6b ${label}`, toml);
  }
});

void test("F3: a date tomllib rejects, such as year 0000, fails the whole file", (t) => {
  for (const date of ["0000-01-01", "2020-13-01", "2023-02-29"]) {
    const toml = `service_tier = "priority"\nday = ${date}\n`;
    assert.deepEqual(inspectCodexToml(toml), { kind: "none" }, date);
    assert.equal(isTsDefer(checkCliCase(t, date, toml, expiredApproval).ts), false, date);
  }
  const first = inspectCodexToml('service_tier = "priority"\nday = 0001-01-01\n');
  assert.deepEqual(first, { kind: "value", profile: undefined, tier: "priority" });
});

void test("F14: inline profiles resolve before approval pruning", (t) => {
  const cases: readonly [string, string, string][] = [
    [
      "selected profile inline priority with expired approval",
      'profile = "a"\n[profiles]\na = {service_tier = "priority"}\n',
      expiredApproval,
    ],
    [
      "selected profile inline priority without approval",
      'profile = "a"\n[profiles]\na = {service_tier = "priority"}\n',
      "",
    ],
    [
      "root priority with profile inline default and expired approval",
      'profile = "a"\nservice_tier = "priority"\n[profiles]\na = {service_tier = "default"}\n',
      expiredApproval,
    ],
  ];
  for (const [label, toml, extra] of cases) {
    const fast = !toml.includes('service_tier = "default"');
    const dir = sandbox(t, { "config.toml": toml });
    assert.equal(hasFastTierDefault(join(dir, "config.toml"), "codex"), fast, label);
    const { ts } = checkCliCase(t, `F14 ${label}`, toml, extra);
    assert.equal(ts.stdout.includes("restore "), fast, label);
  }
});

void test("F6b Unicode whitespace: 5 non-ASCII spaces invalidate the file instead of being trimmed", (t) => {
  const chars: readonly [string, string][] = [
    ["U+3000 ideographic space", "\u3000"],
    ["U+2003 em space", "\u2003"],
    ["U+2028 line separator", "\u2028"],
    ["mid-file U+FEFF", "\uFEFF"],
    ["U+1680 ogham space mark", "\u1680"],
  ];
  for (const [label, ch] of chars) {
    const leading = `service_tier = "priority"\n${ch}x = 1\n`;
    const trailing = `service_tier = "priority"${ch}\n`;
    const beforeComment = `service_tier = "priority"${ch}# note\n`;
    for (const [pos, toml] of [
      ["leading", leading],
      ["trailing", trailing],
      ["before comment", beforeComment],
    ] as const) {
      assert.deepEqual(inspectCodexToml(toml), { kind: "none" }, `${label} (${pos})`);
    }
    const { ts } = checkCliCase(t, `${label} (trailing)`, trailing);
    assert.equal(isTsDefer(ts), false, label);
  }
});

void test("F1 round 1: 5 valid Codex config.toml shapes answer natively with rc=0 matching Python", (t) => {
  const cases: readonly [string, string][] = [
    ["mcp_servers float startup_timeout_sec", "[mcp_servers.x]\nstartup_timeout_sec = 10.0\n"],
    ["underscored int model_context_window", "model_context_window = 1_000_000\n"],
    [
      "array-of-tables [[skills.config]]",
      '[[skills.config]]\npath = "/a"\nenabled = true\n[[skills.config]]\npath = "/b"\nenabled = false\n',
    ],
    [
      "unrelated profile key under nested table",
      '[model_providers.amazon-bedrock.aws]\nprofile = "corp"\n',
    ],
    ["calendar-valid local date in [notice]", "[notice]\nd = 2026-01-01\n"],
  ];
  for (const [label, toml] of cases) {
    assert.deepEqual(inspectCodexToml(toml), { kind: "none" }, `F1 ${label}: inspectCodexToml`);
    for (const [modeLabel, extra] of [
      ["without approval", ""],
      ["with expired approval", expiredApproval],
    ] as const) {
      const { ts } = checkCliCase(t, `F1 ${label} (${modeLabel})`, toml, extra);
      assert.equal(ts.exitCode, 0, label);
    }
  }
});

void test("F1 round 1 negatives: invalid dates, numbers, and [[a]]/[a] conflicts never return value", (t) => {
  const cases: readonly [string, string][] = [
    ["invalid month 2020-13-01", 'service_tier = "priority"\nd = 2020-13-01\n'],
    ["non-leap 2021-02-29", 'service_tier = "priority"\nd = 2021-02-29\n'],
    ["double underscore int 1__0", 'service_tier = "priority"\nn = 1__0\n'],
    ["underscore before dot 1_.0", 'service_tier = "priority"\nf = 1_.0\n'],
    ["leading zero float 01.0", 'service_tier = "priority"\nf = 01.0\n'],
    ["[[a]] then [a] conflict", 'service_tier = "priority"\n[[a]]\n[a]\n'],
    ["[a] then [[a]] conflict", 'service_tier = "priority"\n[a]\n[[a]]\n'],
  ];
  for (const [label, toml] of cases) {
    assert.notEqual(
      inspectCodexToml(toml).kind,
      "value",
      `F1 negative ${label}: must not accept as valid value`,
    );
    checkCliCase(t, `F1 negative ${label}`, toml);
  }
});

void test("generated differential test: 2000 seeded TOML cases vs Python tomllib", (t) => {
  let seed = 0x5eed1237;
  const next = (n: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const pick = (arr: readonly string[]): string => arr[next(arr.length)] ?? "";

  const headers = [
    "[a]",
    "[b]",
    "[a.b]",
    "[a.b.c]",
    "[ a . b ]",
    '["a"]',
    "['a']",
    "[profiles]",
    "[profiles.a]",
    '[profiles."a"]',
    "[profiles.a.sub]",
    "[a.]",
    "[a..b]",
    "[a b]",
    "[é]",
    "[[a]]",
    "[[a.b]]",
    "[[a.b.c]]",
    "[[skills.config]]",
    "[[profiles]]",
    "[[profiles.a]]",
  ];
  const keys = [
    "a",
    "b",
    "c",
    "x",
    "y",
    "service_tier",
    "profile",
    "a.b",
    "a.b.c",
    '"a"',
    "'a'",
    "profiles.a.service_tier",
  ];
  const vals = [
    '"a"',
    '"default"',
    '"priority"',
    "'priority'",
    "1",
    "01",
    "1_000_000",
    "1__0",
    "_1",
    "1_",
    "0_0",
    "10.0",
    "1_0.2_5e-02",
    "1_.0",
    "1._0",
    "01.0",
    "1.",
    ".1",
    "inf",
    "nan",
    "2026-01-01",
    "2020-02-29",
    "2021-02-29",
    "2020-13-01",
    "0000-01-01",
    "2020-04-31",
    "true",
    "True",
    "[]",
    "[1, 2]",
    "[1,,2]",
    "{}",
    "{a=1,a=2}",
    '{service_tier = "priority"}',
    "garbage",
    "",
  ];
  const ws = ["", " ", "\t", "\u3000", "\u2003", "\u2028", "\uFEFF", "\u1680"];
  const suffixes = ["", " # ok", "#x", "\u3000# c"];

  // Read-only routes: resolve the selected key (including non-string overrides), skip
  // malformed documents. Unsafe size/depth may defer. Never lock, sample or edit settings.
  const cases: string[] = [
    'profile="a"\nprofiles={a.service_tier="fast"}',
    'profile=""\nprofiles."".service_tier="fast"',
    'profile="a"\nservice_tier="fast"\nprofiles.a.service_tier=false',
    'profile="a"\nservice_tier="fast"\n[[profiles.a]]\nservice_tier="auto"',
    'profile="a"\nprofiles.a.service_tier="fast"\n[profiles.a.sub]',
    'profile="a"\n[profiles.a]\nservice_tier="""fa\\\n st"""',
    '"service\\u005ftier"="f\\U00000061st"',
    ...[
      "x=[0xff,0b1_0,0o7,1e-2,-inf,+nan]",
      "x=[12:34:56.1,2024-02-29 12:34:56Z,2024-01-01t12:34:56-02:00]",
      "x=[1, # comment\r\n2,]",
      'x="\u00a0" # """',
      "x='''\nhello # world\n'''",
      "x={a.b=1,a.c=2}",
      "x={a={b=1},a.c=2}",
      "x={a=1,}",
      "x=2024-02-30T12:00:00Z",
      "x=2024-02-29T12:00:00+24:00",
      "x={a=1}\n[x.b]",
      "x=24:00:00",
      "x=12:34:56Z",
      'x="\\uD800"',
      'x="\\U00110000"',
      'x="\\x41"',
      'x="""unclosed',
      "x=1e_2",
      "x=0x_F",
      "x=0b2",
      "x=0o8",
      "x=" + "9".repeat(4301),
      "[[a]]\n[a.b]\n[[a]]\n[a.b]",
      "[a.b]\n[a]\nb.x=1",
    ].map((line) => 'service_tier="fast"\n' + line),
  ];
  for (let i = 0; i < 2000; i++) {
    const lines: string[] = [];
    const count = 1 + next(5);
    for (let j = 0; j < count; j++) {
      if (next(3) === 0) {
        lines.push(`${pick(ws)}${pick(headers)}${pick(suffixes)}`);
      } else {
        const k = pick(keys);
        const v = pick(vals);
        lines.push(`${pick(ws)}${k} = ${v}${pick(suffixes)}`);
      }
    }
    cases.push(lines.join("\n") + (next(2) === 0 ? "\n" : ""));
  }

  const pyScript = [
    "import json, sys, tomllib",
    "cases = json.loads(sys.stdin.read())",
    "out = []",
    "for raw in cases:",
    "  try:",
    "    doc = tomllib.loads(raw)",
    "  except (ValueError, RecursionError):",
    '    out.append({"ok": False})',
    "    continue",
    '  sel = doc.get("profile") if isinstance(doc.get("profile"), str) else None',
    '  profs = doc.get("profiles")',
    '  ptier = profs.get(sel, {}).get("service_tier") if sel is not None and isinstance(profs, dict) and isinstance(profs.get(sel), dict) else None',
    "  if ptier is not None and not isinstance(ptier, str):",
    '    out.append({"ok": True, "profile": None, "tier": None})',
    "    continue",
    '  rtier = doc.get("service_tier") if isinstance(doc.get("service_tier"), str) else None',
    "  if ptier is not None:",
    '    out.append({"ok": True, "profile": sel, "tier": ptier})',
    "  elif rtier is not None:",
    '    out.append({"ok": True, "profile": None, "tier": rtier})',
    "  else:",
    '    out.append({"ok": True, "profile": None, "tier": None})',
    "print(json.dumps(out))",
  ].join("\n");

  const res = spawnSync("python3", ["-c", pyScript], {
    env: baseEnv(sandbox(t)),
    input: JSON.stringify(cases),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(res.status, 0, `python3 tomllib oracle failed: ${res.stderr}`);
  const pyResults = JSON.parse(res.stdout) as Array<
    { ok: false } | { ok: true; profile: string | null; tier: string | null }
  >;
  assert.equal(pyResults.length, cases.length);

  for (let i = 0; i < cases.length; i++) {
    const raw = cases[i];
    const py = pyResults[i];
    assert.ok(raw !== undefined && py !== undefined);
    const ts = inspectCodexToml(raw);
    if (!py.ok) {
      assert.equal(
        ts.kind,
        "none",
        `case ${i}: invalid TOML accepted as value (${JSON.stringify(raw)}) -> ${JSON.stringify(ts)}`,
      );
      continue;
    }
    assert.notEqual(ts.kind, "defer");
    if (py.tier === null) {
      assert.deepEqual(ts, { kind: "none" }, `case ${i}: expected none for ${JSON.stringify(raw)}`);
    } else {
      assert.deepEqual(
        ts,
        { kind: "value", profile: py.profile ?? undefined, tier: py.tier },
        `case ${i}: value mismatch for ${JSON.stringify(raw)}`,
      );
    }
  }
});

void test("configured defaults match the frozen oracle without changing any file or mtime", (t) => {
  const fast = 'service_tier="priority"\n';
  const inputs = [
    fast,
    "service_tier='standard'",
    "service_tier='future'",
    "service-tier='fast'",
    'profile="a"\nprofiles.a.service_tier="""fa\\\r\n st"""',
    'profile="a"\nprofiles={a.service_tier="\\u0066ast"}',
    'profile="a"\n[profiles]\na={service_tier="fast"}',
    'profile="a"\n' + fast + "profiles.a.service_tier=[]",
    'profile="b"\n' + fast + '[[profiles.b]]\nservice_tier="auto"',
    fast + "x=[0o7,0xF_F,1e2,2024-02-29 12:34:56Z,\n# note\n]",
    fast + "x=1\nx=2",
    fast + "[x]\n[x]",
    "\uFEFF" + fast,
    Buffer.from([0xff]),
    "absent",
    "directory",
    "denied",
    "link",
    "huge",
  ];
  const setup = (): string => {
    const root = sandbox(t);
    for (const [i, input] of inputs.entries()) {
      const path = join(root, String(i), "config.toml");
      mkdirSync(dirname(path));
      if (input === "absent") continue;
      if (input === "directory") mkdirSync(path);
      else if (input === "link") symlinkSync("../0/config.toml", path);
      else if (input === "denied") {
        writeFileSync(path, fast);
        chmodSync(path, 0);
      } else writeFileSync(path, input === "huge" ? fast + "#".repeat(1 << 20) : input);
    }
    return root;
  };
  const snapshot = (root: string) =>
    ["", ...readdirSync(root, { recursive: true, encoding: "utf8" })].sort().map((name) => {
      const path = join(root, name);
      const info = lstatSync(path, { bigint: true });
      return [
        name,
        info.mtimeNs,
        info.mode,
        info.isFile() && (info.mode & 0o400n) !== 0n ? readFileSync(path) : null,
      ];
    });
  const py = setup();
  const before = snapshot(py);
  const oracle = spawnSync(
    "python3",
    [
      "-c",
      [
        "import json, os, sys, orch_core, orch_usage_tiers",
        "out = []",
        "for i in range(int(sys.argv[1])):",
        "  os.environ['CODEX_HOME'] = os.path.abspath(str(i))",
        "  out.append([[p,f,s,t] for p,_,f,s,t in orch_usage_tiers._fast_provider_defaults(orch_core, {}, {})])",
        "print(json.dumps(out))",
      ].join("\n"),
      String(inputs.length),
    ],
    {
      cwd: py,
      encoding: "utf8",
      env: { ...baseEnv(py), PYTHONPATH: dirname(ORCH), PYTHONDONTWRITEBYTECODE: "1" },
    },
  );
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.deepEqual(snapshot(py), before);
  const expected = JSON.parse(oracle.stdout) as string[][][];
  assert.equal(expected[0]?.[0]?.[3], "priority");
  const root = setup();
  const initial = snapshot(root);
  for (const [i, input] of inputs.entries()) {
    const env = { ...baseEnv(root), CODEX_HOME: join(root, String(i)) };
    const read = () =>
      fastTierDefaults(new Map(), { catalog: new Map(), cwd: root, env }).map(
        ({ provider, field, standard, tier }) => [provider, field, standard, tier],
      );
    if (input === "huge") assert.throws(read, { message: "tier settings file needs Python" });
    else assert.deepEqual(read(), expected[i], String(i));
  }
  assert.deepEqual(snapshot(root), initial);
});
