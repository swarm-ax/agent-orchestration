import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runLedgerCommand } from "./entry.ts";

// Differential parity for the `history` listing: orch.py and the port read the same files. A
// handled case matches stdout, stderr and the exit code and neither side changes the tree; a
// deferred case hands over to Python and the port changes nothing.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

type Setup = {
  home?: Record<string, string | Buffer>;
  links?: Record<string, string>;
  /** assets.yaml as the caller names it, below the assets directory. */
  assetsAt?: string;
};

const line = (row: Record<string, unknown>): string => JSON.stringify(row) + "\n";
const select = (ref: string | null, extra: Record<string, unknown> = {}): string =>
  line({
    ts: "2026-01-02T03:04:05+00:00",
    event: "select",
    repo: "o/r",
    provider: "claude",
    model: "opus",
    effort: "high",
    role: "implementer",
    ...(ref === null ? {} : { ref }),
    ...extra,
  });
const complete = (ref: string | null, extra: Record<string, unknown> = {}): string =>
  line({
    ts: "2026-01-02T04:04:05.123+05:30",
    event: "complete",
    repo: "o/r",
    role: "implementer",
    outcome: "ok",
    findings: 0,
    ...(ref === null ? {} : { ref }),
    ...extra,
  });

const RICH = [
  select("PR-1", { surface_rule: "stacked", provisional: true }),
  complete("PR-1", { reviewer: "codex:gpt", findings: 3, outcome: "rework", mismatch: true }),
  select("PR-2", { role: "reviewer", model: "gpt", provider: "codex" }),
  complete("PR-2", { role: "reviewer", handback: true, failure_class: "infra" }),
  select("orch", { role: "orchestrator", effective: "claude:opus @ XHIGH" }),
  select("orch-bad", { role: "orchestrator", effective: "no rung" }),
  select("PR-3", { surface_rule: "harness", model: "módelo-ñ 🚀" }),
  complete("PR-4", { findings: 2, outcome: "" }),
  complete("PR-5", { role: "unknown", provider: "p", model: "m", effort: "low" }),
  select(null),
  select("   \u00a0"),
  line({ event: "friction", ref: "PR-9", note: "ignored" }),
  line({ event: "usage", ref: "PR-6", role: "implementer", cost: 0.25, tokens: 12 }),
  line({ event: "gate", ref: "PR-9" }),
  complete("./dir/PR 7 ñ"),
  select("PR-1", { model: "sonnet" }),
  "\n",
  "[1, 2]\n",
].join("");

const FOLLOWUPS = `providers:
  - id: claude
    policy: normal
    efforts: [low, high]
    max_concurrent: 2
    groups:
      - name: main
        status: ok
followups:
  - ref: PR-1
    kind: review
  - ref: PR-1
  - ref: gone
    kind: ci
  - ref: "  spaced item  "
    kind: review
`;

const many = Array.from({ length: 14 }, (_, at) => select(`item-${at}`)).join("");
const ledger = (body: string | Buffer): Setup => ({ home: { "ledger.jsonl": body } });
const rich: Setup = { home: { "ledger.jsonl": RICH, "assets.yaml": FOLLOWUPS } };

const ARCHIVE = "ledger.jsonl.archive-000000000000000";
/** The first archive ends without a newline; the attempts of PR-1 are spread over three segments. */
const ARCHIVED: Setup = {
  home: {
    [`${ARCHIVE}2`]: complete("PR-1", { outcome: "rework", findings: 1 }) + select("PR-8"),
    [`${ARCHIVE}1`]: RICH + select("PR-1", { model: "older" }).trimEnd(),
    "ledger.jsonl": select("PR-8", { model: "newer" }) + many,
    "assets.yaml": FOLLOWUPS,
  },
};

const pool = (body: string): Setup => ({
  home: { "assets.yaml": `providers:\n  - id: demo\n    ${body}\n`, "ledger.jsonl": RICH },
});

const handled: [string, string[], Setup][] = [
  ["rich", [], rich],
  ["last", ["--last", "2"], rich],
  ["last zero", ["--last", "0"], rich],
  ["last glued", ["--last=100"], rich],
  ["role implementer", ["--role", "implementer"], rich],
  ["role reviewer", ["--role", "reviewer", "--last", "1"], rich],
  ["role orchestrator", ["--role", "orchestrator"], rich],
  ["role unknown", ["--role", "unknown"], rich],
  ["ref", ["--ref", "PR-1"], rich],
  ["ref with followup only", ["--ref", "gone"], rich],
  ["ref with followup only and last", ["--ref", "gone", "--last", "1"], rich],
  ["ref with usage only", ["--ref", "PR-6"], rich],
  ["ref with usage only and last zero", ["--ref", "PR-6", "--last", "0"], rich],
  ["ref of another role", ["--ref", "PR-1", "--role", "reviewer"], rich],
  ["unknown ref", ["--ref", "PR-404"], rich],
  ["full and now", ["--full", "--now", "2026-02-01T00:00:00-03:00"], rich],
  ["capped", [], ledger(many)],
  ["uncapped", ["--full"], ledger(many)],
  ["empty ledger", [], ledger("")],
  ["absent ledger", [], { home: { "assets.yaml": FOLLOWUPS } }],
  ["absent everything", [], {}],
  ["empty assets", [], { home: { "assets.yaml": "", "ledger.jsonl": many } }],
  [
    "path-like refs",
    [],
    ledger(["./a/.", "/x/y//", "~/", "C:\\dir\\f", "a b/c"].map((ref) => select(ref)).join("")),
  ],
  ["no final newline", [], ledger(select("a") + select("b").trimEnd())],
  [
    "anchored yaml",
    [],
    { home: { "assets.yaml": "followups: &f []\nx: *f\n", "ledger.jsonl": many } },
  ],
  ["plans beside", [], { home: { "plans/p.md": "x", "ledger.jsonl": many } }],
  ["models", ["--models"], {}],
  ["models ignores ref", ["--models", "--ref", "x", "--last", "1", "--risk", "low"], {}],
  ["models role refusal", ["--models", "--role", "reviewer"], {}],
  ["models json", ["--models", "--json", "--now", "2026-01-02T03:04:05+05:30"], {}],
  ["models json zulu", ["--models", "--json", "--now=2026-01-01T00:00:00Z"], {}],
  ["positive limits", [], pool("tpm_limit: 5\n    max_concurrent: 2 # two")],
  ["over the rotation size", [], ledger(select("a").repeat(16_000))],
  ["archives only", [], { home: { [`${ARCHIVE}1`]: RICH } }],
  ["archives out of order", ["--full"], ARCHIVED],
  ["ref across archives", ["--ref", "PR-1"], ARCHIVED],
  ["last across archives", ["--last", "1"], ARCHIVED],
  ["misnamed archive", [], { home: { "ledger.jsonl": many, "ledger.jsonl.archive-0001": RICH } }],
  [
    "a custom rotation size",
    [],
    {
      home: {
        "assets.yaml": "preferences:\n  ledger:\n    rotate_bytes: 10\n",
        "ledger.jsonl": many,
      },
    },
  ],
  // `json.loads` and `JSON.parse` both keep the last of a repeated key.
  [
    "repeated keys",
    [],
    ledger('{"event":"select","model":"m","ref":"a","x":{"ref":1},"ref":"b","model":"n"}\n'),
  ],
];

const deferred: [string, string[], Setup][] = [
  ["gates", ["--gates"], rich],
  ["context", ["--context", "--role", "orchestrator"], rich],
  ["context quality events", ["--context", "--quality-events"], rich],
  ["usage", ["--usage"], rich],
  ["by", ["--by", "model,effort", "--role", "implementer"], rich],
  ["json", ["--json"], rich],
  ["models with a ledger", ["--models"], ledger(RICH)],
  ["models with an empty ledger", ["--models"], ledger("")],
  ["models with assets", ["--models"], { home: { "assets.yaml": FOLLOWUPS } }],
  ["models with a local catalog", ["--models"], { home: { "catalog.local.yaml": "" } }],
  ["models with quality events", ["--models", "--quality-events"], {}],
  ["models all", ["--models", "--all"], {}],
  ["models json without now", ["--models", "--json"], {}],
  ["models json refusal", ["--models", "--json", "--role", "reviewer"], {}],
  ["split usage", [], { home: { "ledger.jsonl": many, "ledger.jsonl.usage.jsonl": "" } }],
  ["ordered", [], { home: { "ledger.jsonl": many, "ledger.jsonl.order": "" } }],
  ["rollup", [], { home: { "ledger.jsonl.rollup.json": "{}" } }],
  ["oversized", [], ledger(Buffer.alloc(2 ** 25 + 1, "\n"))],
  ["archive with a torn line", [], { home: { [`${ARCHIVE}1`]: '{"event":' } }],
  ["archive that is a link", [], { home: { real: many }, links: { [`${ARCHIVE}1`]: "real" } }],
  ["linked ledger", [], { home: { real: many }, links: { "ledger.jsonl": "real" } }],
  ["carriage return", [], ledger(select("a") + "\r" + select("b"))],
  ["byte order mark", [], ledger("\ufeff" + select("a"))],
  ["invalid UTF-8", [], ledger(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]))],
  ["torn line", [], ledger(select("a") + '{"event":')],
  ["NaN", [], ledger('{"event":"select","model":"m","ref":"a","x":NaN}\n')],
  ["Infinity", [], ledger('{"event":"select","model":"m","ref":"a","x":-Infinity}\n')],
  ["unsafe findings", [], ledger(complete("a", { findings: 2 ** 53 }))],
  ["float flag", [], ledger('{"event":"select","model":"m","ref":"a","provisional":0.0}\n')],
  // Python warns about each of these before the listing or the refusal.
  ["zero tpm_limit", [], pool("tpm_limit: 0")],
  ["zero tpm_limit with quality events", ["--quality-events"], pool("tpm_limit: 0")],
  ["float tpm_limit", [], pool("tpm_limit: 5.0")],
  ["anchored float tpm_limit", [], pool("note: &n 5.0\n    tpm_limit: *n")],
  ["text tpm_limit", [], pool('tpm_limit: "5"')],
  ["float max_concurrent", [], pool("max_concurrent: &n 2.0")],
  ["zero max_concurrent", [], pool("max_concurrent: 0")],
  // The UTC instant is in year 10000, where Python raises OverflowError.
  ["models past year 9999", ["--models", "--now", "9999-12-31T23:59:59-00:01"], {}],
  ["models json past year 9999", ["--models", "--json", "--now=9999-12-31T23:59:59-00:01"], {}],
  ["float findings", [], ledger('{"event":"complete","ref":"a","findings":2.0,"outcome":"ok"}\n')],
  ["text findings", [], ledger(complete("a", { findings: "3" }))],
  ["lone surrogate", [], ledger('{"event":"select","model":"\\ud800","ref":"a"}\n')],
  ["select without a model", [], ledger(line({ event: "select", repo: "r" }))],
  ["non-string model", [], ledger(select("a", { model: 5 }))],
  ["tiered usage", [], ledger(line({ event: "usage", service_tier: "fast" }))],
  ["split layout", [], { home: { "assets.yaml": "preferences:\n  ledger:\n    layout: split\n" } }],
  ["harness overlay", [], { home: { "assets.yaml": "harnesses:\n  t3: {}\n" } }],
  ["bad policy", [], { home: { "assets.yaml": "providers:\n  - id: a\n    policy: sometimes\n" } }],
  ["bad efforts", [], { home: { "assets.yaml": "providers:\n  - id: a\n    efforts: []\n" } }],
  ["numeric followup", [], { home: { "assets.yaml": "followups:\n  - ref: 12\n" } }],
  ["linked assets to nowhere", [], { links: { "assets.yaml": "missing" } }],
  ["assets path climbs", [], { home: { "d/x": "" }, assetsAt: "d/../assets.yaml" }],
  ["assets path ends in a slash", [], { assetsAt: "assets.yaml/" }],
  ["year zero", ["--now", "0000-01-01T00:00:00+00:00"], rich],
  ["week date", ["--now", "2026-W10-1T00:00:00+00:00"], rich],
  ["fractional offset", ["--now", "2026-01-01T00:00:00+00:00:00.5"], rich],
  ["midnight 24", ["--now", "2026-01-01T24:00:00+00:00"], rich],
  ["naive now", ["--now", "2026-01-01T00:00:00"], rich],
  ["huge last", ["--last", "2147483648"], rich],
];

/** Every entry below `dir` with its bytes or link target. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) return `${name} -> ${readlinkSync(path)}`;
      return info.isFile() ? `${name}: ${readFileSync(path, "base64")}` : name;
    });
}

function inBox(setup: Setup, run: (home: string, work: string, assets: string) => void): void {
  const box = mkdtempSync(join(tmpdir(), "history-port-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home);
    mkdirSync(work);
    for (const [name, body] of Object.entries(setup.home ?? {})) {
      mkdirSync(dirname(join(home, name)), { recursive: true });
      writeFileSync(join(home, name), body);
    }
    for (const [name, target] of Object.entries(setup.links ?? {}))
      symlinkSync(target, join(home, name));
    run(home, work, `${home}/${setup.assetsAt ?? "assets.yaml"}`);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

const environment = (home: string, assets: string): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: home,
  AGENT_ORCHESTRATION_ASSETS: assets,
  LANG: "C.UTF-8",
  PYTHONDONTWRITEBYTECODE: "1",
});

for (const [name, args, setup] of handled) {
  await test(`history answers: ${name}`, () => {
    inBox(setup, (home, work, assetsPath) => {
      const env = environment(home, assetsPath);
      const before = tree(home);
      const actual = runLedgerCommand("history", args, { cwd: work, assetsPath, env });
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      const expected = spawnSync("python3", ["-I", orch, "history", ...args], {
        cwd: work,
        env,
        encoding: "utf8",
      });
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
      );
      assert.deepEqual(tree(home), before);
      assert.deepEqual(tree(work), []);
    });
  });
}

for (const [name, args, setup] of deferred) {
  await test(`history defers: ${name}`, () => {
    inBox(setup, (home, work, assetsPath) => {
      const before = tree(home);
      const env = environment(home, assetsPath);
      const actual = runLedgerCommand("history", args, { cwd: work, assetsPath, env });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.deepEqual(tree(home), before);
      assert.deepEqual(tree(work), []);
    });
  });
}

await test("history reads no data without the caller's environment", () => {
  inBox(rich, (_home, work, assetsPath) => {
    const actual = runLedgerCommand("history", [], { cwd: work, assetsPath });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
  });
});

// Python answers `history` with a hold when it cannot read the checkout's policy.
await test("history defers: unreadable repository policy", () => {
  inBox(rich, (home, work, assetsPath) => {
    mkdirSync(join(work, "AGENTS.md"));
    const env = environment(home, assetsPath);
    const python = spawnSync("python3", ["-I", orch, "history"], { cwd: work, env });
    assert.equal(python.status, 1);
    const actual = runLedgerCommand("history", [], { cwd: work, assetsPath, env });
    assert.equal(actual.status, "defer", JSON.stringify(actual));
  });
});

// Python's Git keeps the variables the engine's Git drops, so it can name another directory and
// read a policy the engine never looks at.
const hidden: [string, (path: string) => void, (missing: string) => string][] = [
  ["unreadable AGENTS.md", (path) => writeFileSync(path, "", { mode: 0 }), (missing) => missing],
  ["AGENTS.md directory", (path) => mkdirSync(path), (missing) => missing],
  ["empty value", (path) => writeFileSync(path, "", { mode: 0 }), () => ""],
];

for (const [name, policy, value] of hidden) {
  await test(`history defers: GIT_COMMON_DIR with a policy below the root, ${name}`, () => {
    inBox(rich, (home, work, assetsPath) => {
      const env = environment(home, assetsPath);
      execFileSync("git", ["init", "-q"], { cwd: work, env });
      const cwd = join(work, "sub");
      mkdirSync(cwd);
      policy(join(cwd, "AGENTS.md"));
      const moved = { ...env, GIT_COMMON_DIR: value(join(home, "moved-common-dir")) };
      const python = spawnSync("python3", ["-I", orch, "history"], { cwd, env: moved });
      assert.equal(python.status, 1);
      const actual = runLedgerCommand("history", [], { cwd, assetsPath, env: moved });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
    });
  });
}
