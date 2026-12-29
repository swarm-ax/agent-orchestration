// CLI differentials for the fast-tier part of `probe` (#3237): Python against the engine alone, with
// `AO_ALLOW_PYTHON=0`, so a handoff cannot hide a wrong answer.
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

import { approvalDeadline } from "./probe-approvals.ts";
import { claudeFastMode } from "./probe-claude-settings.ts";
import { fastTierReport } from "./probe-fast-report.ts";
import { fastTierDefaults } from "./probe-fast-tier.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const CLI = join(import.meta.dirname, "../../cli.ts");
const NOW = "2026-12-25T12:00:00+00:00";
const PAST = "2026-12-20T00:00:00+00:00";
const PRIORITY = 'service_tier = "priority"\n';

type Files = Readonly<Record<string, string | Buffer>>;
type Setup = { files: Files; args?: readonly string[]; env?: Record<string, string>; dir?: string };
type Out = { exitCode: number | null; stdout: string; stderr: string; assets: string | undefined };

function run(t: TestContext, engine: "python" | "ts", setup: Setup): Out {
  const root = mkdtempSync(join(tmpdir(), "ao-probe-ft-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, setup.dir ?? "h");
  mkdirSync(home);
  for (const [name, body] of Object.entries(setup.files)) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), body, { mode: 0o600 });
  }
  const assets = join(home, "assets.yaml");
  // `--provider none` samples a pool without a probe, so no provider tool runs.
  const args = ["probe", "--assets", assets, "--now", NOW, "--provider", "none"];
  args.push(...(setup.args ?? []));
  const python = engine === "python";
  const out = spawnSync(python ? "python3" : process.execPath, [python ? ORCH : CLI, ...args], {
    cwd: home,
    encoding: "utf8",
    env: {
      HOME: home,
      CODEX_HOME: join(home, ".codex"),
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      PATH: "/usr/bin:/bin",
      TMPDIR: home,
      TZ: "UTC",
      LC_ALL: "C.UTF-8",
      AO_LEDGER_CACHE: "0",
      ...(python
        ? { AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" }
        : { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }),
      ...setup.env,
    },
  });
  const clean = (text: string): string => text.replaceAll(root, "<D>");
  return {
    exitCode: out.status,
    stdout: clean(out.stdout),
    stderr: clean(out.stderr),
    assets: existsSync(assets) ? clean(readFileSync(assets, "utf8")) : undefined,
  };
}

/** Both engines agree on exit code, output and the written assets; the shared stdout is returned. */
function same(t: TestContext, label: string, setup: Setup): string {
  const python = run(t, "python", setup);
  assert.deepEqual(run(t, "ts", setup), python, label);
  assert.equal(python.exitCode, 0, label);
  return python.stdout;
}

const has = (text: string, part: string, label = part): void =>
  assert.ok(text.includes(part), `${label}: ${text}`);
const lacks = (text: string, part: string, label = part): void =>
  assert.ok(!text.includes(part), `${label}: ${text}`);

/** The engine writes nothing and says so where it cannot match Python. */
function defers(t: TestContext, label: string, setup: Setup): void {
  const out = run(t, "ts", setup);
  assert.equal(out.exitCode, 1, label);
  assert.equal(out.stdout, "", label);
  has(out.stderr, "is not ported to the engine", label);
  assert.equal(out.assets, setup.files["assets.yaml"], label);
}

const poolOf = (id: string, extra = "", home = `home-${id}`): string =>
  `  - id: ${id}\n    status: ok\n${extra}    probe:\n      kind: codex\n      codex_home: ${home}\n`;
const pool = (extra = ""): string => poolOf("codex", extra, "codex-home");
const assetsOf = (pools: string, rest = ""): string =>
  `updated: 2026-12-01T00:00:00+00:00\nproviders:\n${pools}${rest}`;
const grants = (entries: readonly string[]): string =>
  entries.length === 0
    ? ""
    : `preferences:\n  approved_fast:\n${entries.map((entry) => `    - ${entry}\n`).join("")}`;
const codex = (toml: string | Buffer, rest = "", pools = pool()): Files => ({
  "assets.yaml": assetsOf(pools, rest),
  "codex-home/config.toml": toml,
});

type Case = { label: string; toml?: string; extra?: string; grants?: readonly string[] };

/** One `--full` run over a pool per case, `c0`, `c1`...; each case gets the lines of its pool. */
function poolLines(t: TestContext, label: string, cases: readonly Case[]): string[] {
  const files: Record<string, string> = {};
  let pools = "  - {id: manual, status: ok}\n";
  for (const [index, { toml, extra }] of cases.entries()) {
    pools += poolOf(`c${index}`, extra);
    files[`home-c${index}/config.toml`] = toml ?? PRIORITY;
  }
  files["assets.yaml"] = assetsOf(pools, grants(cases.flatMap((item) => item.grants ?? [])));
  const lines = same(t, label, { files, args: ["--full"] }).split("\n");
  return cases.map((_, index) => lines.filter((line) => line.includes(`/home-c${index}/`)).join());
}

void test("the bundled catalog's standard tiers apply without --catalog", (t) => {
  const bare = same(t, "flex, no assets", {
    files: { ".codex/config.toml": 'service_tier = "flex"\n' },
  });
  assert.ok(bare.startsWith("[note] no assets file"), bare);
  assert.ok(!bare.includes("restore "), bare);
  const fast = same(t, "priority, no assets", { files: { ".codex/config.toml": PRIORITY } });
  has(fast, "service_tier to default (unapproved fast tier for codex); then ");
  const tiers = ["flex", "FLEX", " auto ", "standard", "default", ""];
  const cases = tiers.map((tier) => ({ label: tier, toml: `service_tier = "${tier}"\n` }));
  assert.deepEqual(poolLines(t, "standard tiers", cases), Array(tiers.length).fill(""));
  const env = { CODEX_HOME: "elsewhere", CLAUDE_CONFIG_DIR: "~/cl" };
  const files = { "elsewhere/config.toml": PRIORITY, "cl/settings.json": '{"fastMode": true}' };
  has(same(t, "homes from variables", { files, env }), "fastMode to false");
  same(t, "--init", { files, env, args: ["--init"] });
});

void test("quirks resolve by provider, backend and family, folding case", (t) => {
  const quirk = (key: string, tiers: string): string =>
    `models: []\nquirks:\n  ${key}: {standard_service_tiers: ${tiers}}\n`;
  const files = codex(
    'service_tier = "Straße"\n',
    "",
    poolOf("mine", "    aliases: [work]\n    family: OpenAI\n", "codex-home"),
  );
  for (const [label, key, tiers, standard] of [
    ["provider", "mine", "[STRASSE, 5]", true],
    ["backend", "codex", "[STRASSE]", true],
    ["family", "openai", "[STRASSE]", true],
    ["another backend", "claude", "[STRASSE]", false],
    ["not a list", "codex", "STRASSE", false],
  ] as const) {
    const args = ["--catalog", "own.yaml"];
    const out = same(t, label, { files: { ...files, "own.yaml": quirk(key, tiers) }, args });
    assert.equal(!out.includes("restore "), standard, label);
  }
  const local = { ...files, "catalog.local.yaml": quirk("codex", "[STRASSE]") };
  lacks(same(t, "catalog.local.yaml", { files: local }), "restore ");
});

void test("approved_fast grants match while active, once expired and when invalid", (t) => {
  const dated = (until: string) => (id: string) => [`{target: ${id}, until: ${until}}`];
  const cases: readonly [string, (id: string) => string[], string][] = [
    ["seconds offset", dated('"2026-12-20T00:00:00+00:00:30"'), "expired at"],
    ["X separator", dated('"2026-12-20X00:00:00Z"'), "expired at"],
    ["first year", dated('"0001-01-01T00:00:00Z"'), "expired at 0001"],
    ["last year", dated('"9999-01-01T00:00:00Z"'), "expires 9999"],
    ["empty bound", dated("next-reset, bound: []"), "unapproved"],
    ["naive backstop", dated('next-reset, backstop: "2026-12-25T12:00:00"'), "unapproved"],
    ["bare target", (id) => [id], " sets priority globally; apply fast"],
    ["undated map", (id) => [`{target: ${id}}`], "globally; apply fast"],
    ["expired", (id) => [`{target: ${id}, until: "${PAST}"}`], "expired at 2026-12-20"],
    ["now", (id) => [`{target: ${id}, until: "${NOW}"}`], "expired at"],
    ["offset", (id) => [`{target: ${id}, until: "2027-01-01T05:00:00+05:00"}`], "T05:00:00+05:00"],
    ["Z", (id) => [`{target: ${id}, until: "2027-01-01T05:00Z"}`], "T05:00:00+00:00"],
    ["alias", (id) => [`{target: ALIAS-${id}, until: "2027-01-01T00:00:00Z"}`], "expires 2027"],
    [
      "latest deadline",
      (id) => [
        `{target: ${id}, until: "2027-01-01T00:00:00Z"}`,
        `{target: ${id}, until: "2027-01-02T00:00:00Z", tier: ultrafast}`,
        `{target: ${id}, until: "${PAST}"}`,
      ],
      "expires 2027-01-02",
    ],
    ["undated wins", (id) => [`{target: ${id}, until: "${PAST}"}`, id], "globally; apply"],
    ["extra field", (id) => [`{target: ${id}, until: "${PAST}", typo: true}`], "unapproved"],
    ["bad deadline", (id) => [`{target: ${id}, until: nonsense}`], "unapproved"],
    ["naive deadline", (id) => [`{target: ${id}, until: "2027-01-01T00:00:00"}`], "unapproved"],
    ["null deadline", (id) => [`{target: ${id}, until: null}`], "unapproved"],
    ["bad tier", (id) => [`{target: ${id}, tier: turbo}`], "unapproved"],
    ["bad condition", (id) => [`{target: ${id}, when: {risk: [none]}}`], "unapproved"],
    ["bad target", (id) => [`"${id}:*"`], "unapproved"],
    ["task condition", (id) => [`{target: ${id}, when: {risk: [low]}}`], "unapproved"],
    ["empty condition", (id) => [`{target: ${id}, when: {}}`], "globally; apply fast"],
    ["another pool", () => ["manual"], "unapproved"],
  ];
  const lines = poolLines(
    t,
    "grants",
    cases.map(([label, entries], index) => ({
      label,
      extra: `    aliases: [alias-c${index}]\n`,
      grants: entries(`c${index}`),
    })),
  );
  for (const [index, [label, , expected]] of cases.entries())
    has(lines[index] ?? "", expected, label);
});

void test("an expired grant stays only while the settings file is fast", (t) => {
  const rest = grants([`{target: codex, until: "${PAST}"}`, `{target: manual, until: "${PAST}"}`]);
  const pools = pool() + "  - {id: manual, status: ok}\n";
  const kept = same(t, "fast", { files: codex(PRIORITY, rest, pools) });
  has(kept, "expired approval: approved_fast manual");
  lacks(kept, "expired approval: approved_fast codex");
  has(kept, "approval for codex expired at");
  const gone = same(t, "standard", { files: codex('service_tier = "flex"\n', rest, pools) });
  has(gone, "expired approval: approved_fast codex");
  const active = grants(['{target: codex, until: "2027-01-01T00:00:00Z"}']);
  has(same(t, "active", { files: codex(PRIORITY, active) }), "\naction: no provider was probed");
});

void test("tiers rank against grants, and the pool's own fast tier counts", (t) => {
  const cases: Case[] = [];
  const add = (item: Case): number => cases.push(item);
  for (const tier of ["fast", " Priority ", "ultrafast", "turbo", "rápido", "a\u200bb"]) {
    const toml = `service_tier = "${tier}"\n`;
    add({ label: `${tier}, none`, toml });
    add({ label: `${tier}, fast`, toml, grants: [`c${cases.length}`] });
    const dated = `{target: c${cases.length}, tier: ultrafast, until: "2027-01-01T00:00:00Z"}`;
    add({ label: `${tier}, ultrafast`, toml, grants: [dated] });
    add({ label: `${tier}, own`, toml, extra: "    service_tier: fast\n" });
    add({ label: `${tier}, asks`, toml, extra: "    service_tier: fast-when-approved\n" });
  }
  const approved = poolLines(t, "tier ranks", cases).flatMap((line, index) =>
    line.includes("restore ") ? [] : [cases[index]?.label],
  );
  assert.deepEqual(approved, [
    "fast, fast",
    "fast, ultrafast",
    "fast, own",
    " Priority , fast",
    " Priority , ultrafast",
    " Priority , own",
    "ultrafast, ultrafast",
  ]);
});

void test("min_headroom weighs the pool's quota readings", (t) => {
  const group = (used: number, extra = ""): string =>
    `{name: g${used}, used_percent: ${used}${extra}}`;
  const cases: readonly [string, string, boolean][] = [
    ["unknown usage", "", false],
    ["enough", "    used_percent: 70\n", true],
    ["too little", "    used_percent: 71\n", false],
    ["tightest group", `    used_percent: 1\n    groups: [${group(10)}, ${group(90)}]\n`, false],
    ["unprobed", `    used_percent: 1\n    groups: [${group(90, ", unprobed: true")}]\n`, true],
    ["with a role", "    used_percent: 1\n", false],
  ];
  const lines = poolLines(
    t,
    "headroom",
    cases.map(([label, extra], index) => ({
      label,
      extra,
      grants: [
        `{target: c${index}, when: {min_headroom: 30${label === "with a role" ? ", role: [reviewer]" : ""}}}`,
      ],
    })),
  );
  for (const [index, [label, , approved]] of cases.entries())
    assert.equal(!(lines[index] ?? "").includes("restore "), approved, `${label}: ${lines[index]}`);
});

void test("many defaults cap their lines unless --full", (t) => {
  const ids = Array.from({ length: 12 }, (_, index) => `cx-${index}`);
  const files = Object.fromEntries(ids.map((id) => [`home-${id}/config.toml`, PRIORITY]));
  const pools = ids.map((id) => poolOf(id)).join("");
  for (const [kind, granted] of [
    ["actions", []],
    ["notes", ids],
    ["one action", ids.slice(1)],
  ] as const) {
    const all = { ...files, "assets.yaml": assetsOf(pools, grants(granted)) };
    has(same(t, kind, { files: all }), "more (rerun with --full)");
    const full = same(t, `${kind} --full`, { files: all, args: ["--full"] });
    lacks(full, "rerun with --full");
  }
});

void test("names and paths print as Python shows them", (t) => {
  const profile = (name: string): string =>
    `profile = '${name}'\n[profiles.'${name}']\nservice_tier = 'priority'\n`;
  const names = [
    "rápido",
    "fast\t1",
    'a\u3000é\\"b',
    "\u200b漢字😀",
    "x".repeat(51),
    "😀".repeat(50),
    "😀".repeat(51),
  ];
  const cases = names.map((name) => ({ label: name, toml: profile(name) }));
  const long = `service_tier = "${"t".repeat(60)}"\n`;
  const lines = poolLines(t, "profiles", [...cases, { label: "long tier", toml: long }]);
  has(lines[0] ?? "", "profiles.rápido.service_tier");
  has(lines[1] ?? "", "profiles.fast\\t1.");
  for (const dir of ["rápido", "it's here", "new\nline 'é'", "sp\u00a0ace", "d".repeat(150)])
    same(t, `home ${dir}`, { files: codex(PRIORITY, grants(["codex"])), dir });
  // A location just under its 140-character cap makes the joined action pass 350 characters, so the
  // decision moves to its own line.
  const fixed = join(tmpdir(), "ao-probe-ft-XXXXXX", "codex-home/config.toml").length + 1;
  const wide = codex(profile("p".repeat(60)), "", poolOf("l".repeat(90), "", "codex-home"));
  const dir = "e".repeat(Math.max(1, 139 - fixed));
  has(same(t, "wide", { files: wide, dir }), "next: ");
});

void test("account homes follow the probe Python infers", (t) => {
  const files = { "codex-home/config.toml": PRIORITY, ".codex/config.toml": PRIORITY };
  for (const [label, pools] of [
    ["no kind", "  - {id: codex, probe: {codex_home: codex-home}}\n"],
    ["empty home", '  - {id: a, probe: {kind: codex, codex_home: ""}}\n'],
    ["parent segments", "  - {id: a, probe: {kind: codex, codex_home: x/../codex-home}}\n"],
    ["avoided pool", "  - {id: a, policy: avoid, probe: {kind: codex, codex_home: codex-home}}\n"],
    ["alias of the backend", "  - {id: a, aliases: [codex], probe: {kind: antigravity}}\n"],
  ] as const)
    same(t, label, { files: { ...files, "assets.yaml": assetsOf(pools) } });
});

void test("settings Python cannot read set no tier", (t) => {
  const rest = grants([`{target: codex, until: "${PAST}"}`]);
  for (const [label, files] of [
    ["invalid UTF-8", codex(Buffer.from([0x23, 0xff]), rest)],
    ["year 0000", codex(`${PRIORITY}day = 0000-01-01\n`, rest)],
    ["a directory", { "assets.yaml": assetsOf(pool(), rest), "codex-home/config.toml/x": "" }],
  ] as const) {
    const out = same(t, label, { files });
    has(out, "expired approval: approved_fast codex", label);
    lacks(out, "restore ", label);
  }
});

void test("reset grants and fractional deadlines match Python while rarer ISO forms defer", (t) => {
  for (const until of ["reset", "reset:5h", "next-reset", "2026-12-20T00:00:00.123456Z"])
    same(t, until, { files: codex(PRIORITY, grants([`{target: codex, until: "${until}"}`])) });
  for (const until of [
    "2026-12-20T00:00:00+0000",
    "2026-12-20T00:00:00+00",
    "2026-12-20T00+00:00",
    "2026-12-20T000000+00:00",
    "2026-W51-7T00:00:00+00:00",
    "2026-12-20T24:00:00+00:00",
  ])
    assert.throws(() => approvalDeadline(until), { message: "approval deadline needs Python" });
  same(t, "NaN settings", {
    files: { ".claude/settings.json": '{"x": NaN, "fastMode": true}', "assets.yaml": assetsOf("") },
  });
});

// Read-only routes: valid settings select only literal true, invalid files skip,
// unknown identity or unsafe size defers before sampling. Never edit settings or grants.
function encoded(text: string): Buffer[] {
  const utf8 = Buffer.from(text);
  const utf16 = Buffer.from(text, "utf16le");
  const utf32 = Buffer.alloc(Array.from(text).length * 4);
  Array.from(text).forEach((c, i) => utf32.writeUInt32LE(c.codePointAt(0) ?? 0, i * 4));
  return [utf8, utf16, Buffer.from(utf16).swap16(), utf32, Buffer.from(utf32).swap32()].flatMap(
    (bytes, i) => [
      bytes,
      Buffer.concat([
        Buffer.from(["efbbbf", "fffe", "feff", "fffe0000", "0000feff"][i] ?? "", "hex"),
        bytes,
      ]),
    ],
  );
}

function settingsCases(): Buffer[] {
  const documents: string[] = [];
  for (const key of ["fastMode", "fast\\u004dode", "FastMode", "fastMode ", "x"]) {
    for (const value of [
      "true",
      "false",
      "null",
      "0",
      "1",
      "1.0",
      '"true"',
      "[true]",
      "{}",
      "NaN",
      "Infinity",
      "-Infinity",
    ]) {
      for (const more of ["", ',"fastMode":true', ',"x":[NaN,Infinity,-Infinity,"😀"]']) {
        documents.push(`{\r\n"${key}":${value}${more}}\n`);
      }
    }
  }
  const extra = [
    '{"fastMode":true,"fastMode":false}',
    '{"fastMode":true,"x":"\\ud800"}',
    '{"fastMode":true,"x":-NaN}',
    '{"fastMode":true}x',
    '{"fastMode":true,}',
    "null",
    "[]",
    '{"fastMode":true,"x":' + "1".repeat(4301) + "}",
    '{"fastMode":true,"x":' + "1".repeat(4300) + "}",
    '{"fastMode":true,"x":' + "[".repeat(220) + "1" + "]".repeat(220) + "}",
    '\uFEFF{"fastMode":true}',
  ];
  const raw = (bytes: number[]) =>
    Buffer.concat([Buffer.from('{"fastMode":true,"x":"'), Buffer.from(bytes), Buffer.from('"}')]);
  const outOfRange = Buffer.alloc(4);
  outOfRange.writeUInt32LE(0x110000);
  const invalid32 = Buffer.concat([
    encoded('{"fastMode":true,"x":"')[6] ?? Buffer.alloc(0),
    outOfRange,
    encoded('"}')[6] ?? Buffer.alloc(0),
  ]);
  return [...documents, ...extra]
    .flatMap(encoded)
    .concat([
      raw([0xed, 0xa0, 0x80]),
      raw([0xed, 0xa0, 0x80, 0xff]),
      raw([0xed, 0xbf, 0x80]),
      raw([0xed, 0xa0, 0xbf]),
      raw([0xed, 0xbf, 0xbf]),
      raw([0xed, 0xc0, 0x80]),
      raw([0xed, 0xa0, 0x7f]),
      raw([0xff]),
      invalid32,
      raw([0xed, 0x9f, 0xbf]),
      raw([0xed, 0x9f, 0x7f]),
      raw([0xec, 0xa0, 0x80]),
      raw([0xff, 0xa0, 0x80]),
      Buffer.from([0x7b]),
      raw([0xed, 0xa0, 0xc0]),
      ...encoded('{"fastMode":true,"x":"\ud800"}'),
      ...encoded('{"fastMode":true,"x":"\ud800\\udc00"}'),
      ...encoded('{"fastMode":true,"x":"\\ud800\udfff"}'),
      ...encoded('{"fastMode":true,"x":"\u{10ffff}"}'),
      ...encoded('{"fastMode":true}').map((b) => Buffer.concat([b, Buffer.from([0])])),
      Buffer.from([0xff, 0xfe, 0, 0, 0, 0, 0x11, 0]),
    ]);
}

void test("Python settings bytes, inherited tiers and restore actions match without writes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ao-tier-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inputs = settingsCases();
  const dirs = inputs.map((bytes, i) => {
    const dir = join(root, String(i));
    mkdirSync(dir);
    writeFileSync(join(dir, "settings.json"), bytes);
    return dir;
  });
  for (const name of ["absent", "denied", "directory", "link"]) {
    const dir = join(root, name);
    dirs.push(dir);
    mkdirSync(dir);
    const path = join(dir, "settings.json");
    if (name === "denied") {
      writeFileSync(path, '{"fastMode":true}');
      chmodSync(path, 0);
    }
    if (name === "directory") mkdirSync(path);
    if (name === "link") symlinkSync("../0/settings.json", path);
  }
  const snapshot = () =>
    ["", ...readdirSync(root, { recursive: true, encoding: "utf8" })].sort().map((name) => {
      const path = join(root, name);
      const st = lstatSync(path, { bigint: true });
      return [
        name,
        st.mode,
        st.mtimeNs,
        st.isFile() && (st.mode & 256n) !== 0n ? readFileSync(path) : null,
      ];
    });
  const env = {
    HOME: root,
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: root,
    PATH: "/usr/bin:/bin",
  };
  const before = snapshot();
  const py = spawnSync(
    "python3",
    [
      "-c",
      [
        "import json, os, sys, orch_core as core, orch_usage_tiers as tiers",
        "out=[]",
        "for i,home in enumerate(json.load(sys.stdin)):",
        "  os.environ['CLAUDE_CONFIG_DIR']=home",
        "  assets={'providers':[{'id':'mine','probe':{'kind':'claude'},'family':' Équipe '}]}",
        "  key=['mine','claude','anthropic','équipe','other'][i%5]",
        "  cat={'quirks':{key:{'standard_service_tiers':['FAST'] if i%3==0 else []}}}",
        "  raw=list(tiers._fast_provider_defaults(core,{},assets))",
        "  defaults=list(tiers._fast_provider_defaults(core,cat,assets))",
        "  out.append([bool(raw),tiers._fast_default_actions(core,cat,assets,None,defaults)])",
        "print(json.dumps(out))",
      ].join("\n"),
    ],
    {
      encoding: "utf8",
      input: JSON.stringify(dirs),
      env: { ...env, PYTHONPATH: dirname(ORCH), PYTHONDONTWRITEBYTECODE: "1" },
    },
  );
  assert.equal(py.status, 0, py.stderr);
  assert.deepEqual(snapshot(), before);
  const expected = JSON.parse(py.stdout) as [boolean, string[]][];
  for (const [i, home] of dirs.entries()) {
    const bytes = inputs[i];
    if (bytes) assert.equal(claudeFastMode(bytes), expected[i]?.[0], String(i));
    const key = ["mine", "claude", "anthropic", "équipe", "other"][i % 5] ?? "";
    const catalog = new Map([
      [
        "quirks",
        new Map([[key, new Map([["standard_service_tiers", i % 3 === 0 ? ["FAST"] : []]])]]),
      ],
    ]);
    const account = new Map<string, string | Map<string, string>>([
      ["id", "mine"],
      ["family", " Équipe "],
      ["probe", new Map([["kind", "claude"]])],
    ]);
    const assets = new Map([["providers", [account]]]);
    const defaults = fastTierDefaults(assets, {
      catalog,
      cwd: root,
      env: { ...env, CLAUDE_CONFIG_DIR: home },
    });
    assert.deepEqual(
      fastTierReport(defaults, assets, 0),
      { notes: [], actions: expected[i]?.[1] },
      String(i),
    );
  }
  assert.deepEqual(snapshot(), before);
});

void test("merged quirks, escaped location and preserve-fast grant", (t) => {
  const files = {
    "assets.yaml": assetsOf(
      poolOf("mine", "    family: Équipe\n", "codex-home"),
      grants([`{target: mine, until: "${PAST}"}`]),
    ),
    "codex-home/config.toml": PRIORITY,
    "own.yaml": "models: []\nquirks:\n  codex: {standard_service_tiers: [priority]}\n",
    "catalog.local.yaml":
      "quirks:\n  codex: {other: true}\n  équipe: {standard_service_tiers: []}\n",
  };
  const args = ["--catalog", "own.yaml"];
  const out = same(t, "local replaces key", { files, args, dir: "a'\t😀" });
  has(out, "restore ");
  lacks(out, "expired approval:");
  defers(t, "unknown family", {
    files: {
      ...files,
      "assets.yaml": assetsOf(poolOf("mine", "    family: [unknown]\n", "codex-home")),
    },
    args,
  });
  defers(t, "unsafe size", {
    files: { "assets.yaml": assetsOf(""), ".claude/settings.json": " ".repeat((1 << 20) + 1) },
  });
});

void test("only observable Unicode differences require a handoff", (t) => {
  const uncertain = "\u088f";
  const profile = (name: string, tier: string) =>
    codex(`profile='${name}'\nprofiles.'${name}'.service_tier='${tier}'\n`);
  defers(t, "observable profile", { files: profile(uncertain, "priority") });
  same(t, "unused standard profile", { files: profile(uncertain, "auto") });
  same(t, "truncated profile", { files: profile("x".repeat(50) + uncertain, "priority") });
  same(t, "shortened path", { files: codex(PRIORITY), dir: "x".repeat(150) + uncertain });
  defers(t, "observable path", { files: codex(PRIORITY), dir: uncertain });
  const files = codex(PRIORITY, "", poolOf("claude-é", "", "codex-home"));
  const catalog = "models: []\nquirks:\n  anthropic: {standard_service_tiers: [priority]}\n";
  lacks(
    same(t, "Unicode id infers family", {
      files: { ...files, "own.yaml": catalog },
      args: ["--catalog", "own.yaml"],
    }),
    "restore ",
  );
  assert.equal(claudeFastMode(Buffer.from("[".repeat(51000) + "]".repeat(51000))), undefined);
});
