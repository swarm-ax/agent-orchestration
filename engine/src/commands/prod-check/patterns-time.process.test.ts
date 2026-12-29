import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { targetMatches } from "./host.ts";
import { timestamp } from "./time.ts";

const oracle = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const cli = new URL("../../cli.ts", import.meta.url).pathname;

type Case = {
  name: string;
  policy: string;
  target?: string;
  flags?: string[];
  zone?: string;
  code: number;
  action: string;
};

function capture(cwd: string, zone: string, cmd: string, entry: string, args: string[]) {
  const result = spawnSync(cmd, [entry, "prod-check", "--repo-dir", ".", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      TZ: zone,
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      AGENT_ORCHESTRATION_ASSETS: join(cwd, "assets.yaml"),
      AO_ENGINE: "ts",
      AO_ALLOW_PYTHON: "0",
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return {
    code: result.status,
    stdout: result.stdout.replaceAll(cwd, "<repo>"),
    stderr: result.stderr.replaceAll(cwd, "<repo>"),
  };
}

function ledger(cwd: string): unknown[] {
  const path = join(cwd, "ledger.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      delete row.host_id;
      delete row.idempotency_key;
      return row;
    });
}

function index(cwd: string): string {
  const path = join(cwd, "ledger.jsonl.gates.json");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function fixture(root: string, side: string, policy: string): string {
  const assets = join(root, side);
  mkdirSync(assets);
  const repo = join(assets, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "AGENTS.md"), `## Orchestration\n${policy}\n`);
  writeFileSync(join(repo, "assets.yaml"), "preferences: {}\n");
  return repo;
}

function compare(root: string, scenario: Case): void {
  const ts = fixture(root, "ts", scenario.policy);
  const py = fixture(root, "py", scenario.policy);
  const flags = ["--target", scenario.target ?? "prod", ...(scenario.flags ?? [])];
  const zone = scenario.zone ?? "UTC";
  const expected = capture(py, zone, "python3", oracle, flags);
  const actual = capture(ts, zone, process.execPath, cli, flags);
  assert.equal(expected.code, scenario.code, expected.stdout + expected.stderr);
  assert.ok(expected.stdout.includes(scenario.action), expected.stdout);
  assert.deepEqual(actual, expected);
  assert.deepEqual(ledger(ts), ledger(py));
  assert.equal(index(ts), index(py));
}

const present = ["--now", "2026-12-20T12:00:00Z"];
const prod = "- Prod: prod";
const hold = "wait for the carrying PR";
const workflow = "apply the repository workflow";
const window = (now: string, end: string): string[] => [
  "--plan-exception",
  "--now",
  now,
  "--observation-until",
  end,
];

const cases: Case[] = [
  {
    name: "case-folded hostname, trailing dot, and semicolon inside a class",
    policy: "- Prod: dev; PR[O;]D.; fallback",
    target: "PrOd.",
    flags: present,
    code: 3,
    action: hold,
  },
  {
    name: "single star crosses directories and path classes remain case sensitive",
    policy: "- Prod: deploy\\old\\..\\*\\[A-Z]pp",
    target: "deploy/one/two/App",
    flags: present,
    code: 3,
    action: hold,
  },
  {
    name: "literal open bracket in an unterminated class",
    policy: "- Prod: deploy/live/[app",
    target: "deploy/live/[app",
    flags: present,
    code: 3,
    action: hold,
  },
  {
    name: "negated class and Unicode pattern fields reach the gate digest",
    policy: '- Prod: pr[!é]d; bücher.example\n- Merged-result check: ["printf", "é"]',
    flags: present,
    code: 3,
    action: hold,
  },
  {
    name: "hostname patterns do not match paths",
    policy: "- Prod: [!x]*",
    target: "deploy/prod",
    flags: present,
    code: 0,
    action: workflow,
  },
  {
    name: "internal Unicode whitespace invalidates Prod",
    policy: "- Prod: prod; other\u00a0host",
    flags: present,
    code: 3,
    action: "repair repo policy",
  },
  {
    name: "compact calendar, alternate separator, offset hours, and fractional truncation",
    policy: prod,
    flags: window("20261220t070000,1234567-05", "2026-12-20 12:00:00.123457Z"),
    code: 3,
    action: "observe until 2026-12-20T12:00:00+00:00",
  },
  {
    name: "ISO week date and reduced time precision",
    policy: prod,
    flags: window("2026-W51-7T07-05", "2026-12-20T12:01Z"),
    code: 3,
    action: "observe until 2026-12-20T12:01:00+00:00",
  },
  {
    name: "naive now takes the current local offset",
    policy: prod,
    zone: "Etc/GMT+5",
    flags: window(" 2026-12-20 07:00:00 ", "2026-12-20T12:00:01Z"),
    code: 3,
    action: "observe until 2026-12-20T12:00:01+00:00",
  },
  {
    name: "extended date-only now means end of day",
    policy: prod,
    zone: "Etc/GMT-7",
    flags: window("2026-12-20", "2026-12-20T16:59:59Z"),
    code: 0,
    action: "delegate with production scope",
  },
  {
    name: "invalid now uses the wall clock",
    policy: prod,
    flags: window("2026-02-30T24:00:00Z", "2000-01-01T00:00Z"),
    code: 0,
    action: "delegate with production scope",
  },
  {
    name: "a distant observation end with an exact microsecond value still holds",
    policy: prod,
    flags: window("2026-12-20T12:00Z", "9999-01-01T00:00:00.000064Z"),
    code: 3,
    action: "observe until 9999-01-01T00:00:00+00:00",
  },
  {
    name: "distant explicit now compares accurately when no gate needs recording",
    policy: prod,
    flags: window("9999-01-01T00:00:00.000064Z", "9999-01-01T00:00:00Z"),
    code: 0,
    action: "delegate with production scope",
  },
  {
    name: "an invalid observation time rejects before the decision",
    policy: prod,
    flags: window(present[1] ?? "", "2026-12-20T25:00:00Z"),
    code: 1,
    action: "pass an ISO timestamp",
  },
];

for (const scenario of cases) {
  void test(scenario.name, (t) => {
    const root = mkdtempSync(join(tmpdir(), "prod-check-parity-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    compare(root, scenario);
  });
}

void test("target normalization and edge-case classes agree with Python fnmatchcase", () => {
  const patterns = ["[z-a]", "[!z-a]", "[z-a-b]", "[]a]", "[!]]", "[^a]", "[a&&b]", "[😀-🙏]", "?"];
  const hosts = ["a", "b", "-", "]", "^", "&", "A...", "😀", "😃", "🙏", "🚀", "K"];
  const pairs = patterns.flatMap((pattern) => hosts.map((host) => [host, pattern] as const));
  const result = spawnSync(
    "python3",
    [
      "-c",
      `
import fnmatch, json, sys
print(json.dumps([fnmatch.fnmatchcase(host.rstrip(".").lower(), pat.rstrip(".").lower())
                  for host, pat in json.load(sys.stdin)]))
`,
    ],
    { input: JSON.stringify(pairs), encoding: "utf8", timeout: 10_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    pairs.map(([host, pattern]) => targetMatches(host, pattern)),
    JSON.parse(result.stdout),
  );
});

void test("an unrepresentable microsecond still defers before comparing the window", () => {
  assert.throws(() => timestamp("9999-01-01T00:00:00.000001Z"), {
    message: "prod-check timestamp outside microsecond range",
  });
});
