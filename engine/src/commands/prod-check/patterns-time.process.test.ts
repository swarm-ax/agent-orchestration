import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runProdCheck } from "./entry.ts";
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
  zoneDirectory?: string;
  checkout?: string;
  code: number;
  action?: string;
  error?: string;
};

function capture(
  cwd: string,
  zone: string,
  cmd: string,
  entry: string,
  args: string[],
  checkout: string,
  zoneDirectory?: string,
) {
  const result = spawnSync(cmd, [entry, "prod-check", checkout, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      TZ: zone,
      TZDIR: zoneDirectory,
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      AGENT_ORCHESTRATION_ASSETS: join(cwd, "assets.yaml"),
      AO_ENGINE: "ts",
      AO_ALLOW_PYTHON: "0",
    },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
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
  const checkout = scenario.checkout ?? "--repo-dir=.";
  const expected = capture(py, zone, "python3", oracle, flags, checkout, scenario.zoneDirectory);
  const actual = capture(ts, zone, process.execPath, cli, flags, checkout, scenario.zoneDirectory);
  assert.equal(expected.code, scenario.code, expected.stdout + expected.stderr);
  if (scenario.action !== undefined)
    assert.ok(expected.stdout.includes(scenario.action), expected.stdout);
  if (scenario.error !== undefined)
    assert.ok(expected.stderr.includes(scenario.error), expected.stderr);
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
    name: "a stray Z before the offset invalidates now and uses the wall clock",
    policy: prod,
    flags: window("1999-01-01T00:00:00Z+00:00", "2000-01-01T00:00Z"),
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
    name: "a distant observation end retains microseconds",
    policy: prod,
    flags: window("2026-12-20T12:00Z", "9999-01-01T00:00:00.000001Z"),
    code: 3,
    action: "observe until 9999-01-01T00:00:00+00:00",
  },
  {
    name: "distant explicit now compares accurately when no gate needs recording",
    policy: prod,
    flags: window("9999-01-01T00:00:00.000001Z", "9999-01-01T00:00:00Z"),
    code: 0,
    action: "delegate with production scope",
  },
  {
    name: "a subminute offset in the observation end is compared and printed precisely",
    policy: prod,
    flags: window("2026-12-20T12:00:00.499999Z", "2026-12-20T11:59:30-00:00:30.5"),
    code: 3,
    action: "observe until 2026-12-20T11:59:30-00:00:30.500000",
  },
  {
    name: "the compact week boundary distinguishes a digit separator and a weekday",
    policy: prod,
    flags: window("2026W51712Z", "2026W517112Z"),
    code: 3,
    action: "observe until 2026-12-20T12:00:00+00:00",
  },
  {
    name: "the extended week boundary distinguishes a weekday from a signed separator",
    policy: prod,
    flags: window("2026-W51-12Z", "2026-W51-7T12x+00"),
    code: 3,
    action: "observe until 2026-12-20T12:00:00+00:00",
  },
  {
    name: "a naive now reads the caller's POSIX TZ rule",
    policy: prod,
    zone: "XXX3:30",
    flags: window("2026-12-20T07:00", "2026-12-20T10:31Z"),
    code: 3,
    action: "observe until 2026-12-20T10:31:00+00:00",
  },
  {
    name: "an empty TZDIR leaves the system timezone database in use",
    policy: prod,
    zone: "America/New_York",
    zoneDirectory: "",
    flags: window("2026-12-20T07:00", "2026-12-20T13:00Z"),
    code: 3,
    action: "observe until 2026-12-20T13:00:00+00:00",
  },
  {
    name: "missing checkout emits the corrected example before the production decision",
    policy: prod,
    checkout: "--repo-dir=missing checkout",
    flags: present,
    code: 2,
    error: "is not a directory; replace <checkout> with an existing directory",
  },
  {
    name: "a regular file cannot be used as a checkout",
    policy: prod,
    checkout: "--repo=assets.yaml",
    flags: present,
    code: 2,
    error: "is not a directory; replace <checkout> with an existing directory",
  },
  {
    name: "checkout home expansion uses the caller home",
    policy: prod,
    checkout: "--repo-dir=~/",
    flags: present,
    code: 3,
    action: hold,
  },
  {
    name: "a missing checkout component canceled by a parent is recovered",
    policy: prod,
    checkout: "--repo-dir=missing/../.",
    flags: present,
    code: 3,
    action: hold,
  },
  {
    name: "a lexical assets parent is accepted when it reaches the same file",
    policy: prod,
    flags: [...present, "--assets", "../repo/assets.yaml"],
    code: 3,
    action: hold,
  },
  {
    name: "a missing assets path with a directory suffix is empty",
    policy: prod,
    flags: [...present, "--assets", "./missing/"],
    code: 3,
    action: hold,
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
    { input: JSON.stringify(pairs), encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    pairs.map(([host, pattern]) => targetMatches(host, pattern)),
    JSON.parse(result.stdout),
  );
});

void test("instants one microsecond apart remain ordered at both ends of datetime's range", () => {
  for (const year of ["0001", "9999"]) {
    const first = timestamp(`${year}-01-01T00:00:00Z`);
    const next = timestamp(`${year}-01-01T00:00:00.000001Z`);
    assert.ok(first !== undefined && next !== undefined);
    assert.equal(next.micros - first.micros, 1n);
  }
});

void test("the gate uses the caller's timezone without changing the process environment", (t) => {
  const root = mkdtempSync(join(tmpdir(), "prod-check-scoped-zone-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = fixture(root, "engine", prod);
  const vars = { TZ: "XXX3:30", HOME: repo, PATH: process.env.PATH, LANG: "C.UTF-8" };
  const args = ["--target", "prod", ...window("2026-12-20T07:00", "2026-12-20T10:31Z")];
  const result = runProdCheck(args, {
    cwd: repo,
    env: vars,
    assetsPath: join(repo, "assets.yaml"),
  });
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 3,
    stdout:
      "action: observe until 2026-12-20T10:31:00+00:00 or ask the owner to shorten the window\n",
    stderr: "",
  });
  assert.ok(readFileSync(join(repo, "ledger.jsonl"), "utf8").includes("2026-12-20T07:00:00-03:30"));
});

void test("a custom TZDIR requires Python only when the decision needs the local clock", (t) => {
  const root = mkdtempSync(join(tmpdir(), "prod-check-tzdir-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const policy = prod + "\n- Prod-changes: ask";
  const py = fixture(root, "py", policy);
  const ts = fixture(root, "ts", policy);
  const zone = "America/New_York";
  const zoneDirectory = join(root, "nonexistent");
  const args = ["--target", "prod", ...window("2026-12-20T07:00", "2026-12-20T10:31Z")];
  const expected = capture(py, zone, "python3", oracle, args, "--repo-dir=.", zoneDirectory);
  assert.equal(expected.code, 3, expected.stdout + expected.stderr);

  const actual = capture(ts, zone, process.execPath, cli, args, "--repo-dir=.", zoneDirectory);
  assert.equal(actual.code, 1, actual.stdout + actual.stderr);
  assert.ok(actual.stderr.includes("prod-check local clock needs Python for TZDIR"), actual.stderr);
  assert.deepEqual(ledger(ts), []);
  assert.equal(index(ts), "");

  const explicit = ["--target", "prod", ...window("2026-12-20T07:00Z", "2026-12-20T10:31Z")];
  const pyExplicit = fixture(root, "py-explicit", policy);
  const pythonExplicit = capture(
    pyExplicit,
    zone,
    "python3",
    oracle,
    explicit,
    "--repo-dir=.",
    zoneDirectory,
  );
  const engineExplicit = capture(
    ts,
    zone,
    process.execPath,
    cli,
    explicit,
    "--repo-dir=.",
    zoneDirectory,
  );
  assert.deepEqual(engineExplicit, pythonExplicit);
  assert.deepEqual(ledger(ts), ledger(pyExplicit));
  assert.equal(index(ts), index(pyExplicit));
});
