import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runLedgerMutation, type LedgerMutationEnv } from "./entry.ts";

const rx = (source: TemplateStringsArray): RegExp => pythonRegex(source.raw.join(""));

// Differential parity: every handled case replays the same sandbox twice at the same path, once
// with the real orch.py and once with the TS port, and compares the exit code, stdout, stderr and
// the whole tree (type, mode, bytes) afterwards. Only the random idempotency keys are normalized
// (shape and uniqueness are asserted). `defer` cases must leave the sandbox byte for byte intact.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
const skillVersion =
  pythonRegex(String.raw`^ {2}version: "([0-9]+\.[0-9]+\.[0-9]+)"`, "m").exec(
    readFileSync(join(root, "skills/agent-orchestration/SKILL.md"), "utf8"),
  )?.[1] ?? "unknown";
const ASSETS = "AGENT_ORCHESTRATION_ASSETS";
const HOST = "0123456789abcdef0123456789abcdef\n";
const root0 = typeof process.getuid === "function" && process.getuid() === 0;

type Box = { base: string; home: string; work: string; assets: string };
type Run = string[];
type Case = {
  name: string;
  runs: Run[];
  /** Files below the assets directory (`ledger.jsonl`, `ledger.jsonl.lock`, ...). */
  home?: Record<string, string>;
  /** Files below the working directory. */
  work?: Record<string, string>;
  /** Host identity file content; `false` leaves it out. */
  state?: string | false;
  env?: (box: Box) => Record<string, string>;
  unset?: string[];
  assetsAt?: string;
  setup?: (box: Box) => void;
  /** The port must hand over (and leave every file alone) instead of handling the run. */
  defers?: boolean;
  skip?: boolean;
  /** What the ledger must contain afterwards, so a case cannot pass by writing nothing. */
  has?: RegExp;
};
type Outcome = { code: number | null; stdout: string; stderr: string };

type Over = Record<string, string | null>;
const FIELDS: Over = {
  event: "select",
  repo: "r",
  complexity: "trivial",
  risk: "low",
  provider: "openai",
  model: "gpt",
  effort: "low",
  now: "2026-01-01T00:00:00+00:00",
};
const COMPLETE: Over = {
  event: null,
  complexity: "hard",
  risk: "high",
  provider: "claude",
  model: "opus",
  effort: "high",
  outcome: "ok",
  now: "2026-01-01T00:05:00+00:00",
};
/** `log` flags from the defaults above; `null` drops a flag, `extra` follows as given. */
const args = (over: Over, ...extra: string[]): Run => [
  "log",
  ...Object.entries({ ...FIELDS, ...over }).flatMap(([name, value]) =>
    value === null ? [] : [`--${name}`, value],
  ),
  ...extra,
];
/** A select, then a complete, by a reviewer (no checkout is consulted). */
const sel = (over: Over = {}, ...extra: string[]): Run =>
  args({ role: "reviewer", ...over }, ...extra);
const fin = (over: Over = {}, ...extra: string[]): Run =>
  args({ ...COMPLETE, role: "reviewer", ...over }, ...extra);
const c = (name: string, runs: Run[], extra: Partial<Case> = {}): Case => ({
  name,
  runs,
  ...extra,
});
const d = (name: string, runs: Run[], extra: Partial<Case> = {}): Case =>
  c(name, runs, { ...extra, defers: true });
const ledgerRow = JSON.stringify({ ts: "2025-01-01T00:00:00+00:00", event: "select", repo: "r" });

function git(box: Box, ...params: string[]): void {
  const fixed = "2026-01-01T00:00:00+00:00";
  execFileSync("git", params, {
    cwd: box.work,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_AUTHOR_DATE: fixed,
      GIT_COMMITTER_DATE: fixed,
    },
  });
}
const checkout = (box: Box): void => {
  writeFileSync(join(box.work, "a.txt"), "a\n");
  git(box, "init", "-q", "-b", "main");
  git(box, "add", "a.txt");
  git(box, "commit", "-q", "-m", "one");
};
const lay = (dir: string, files: Record<string, string>): void => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
};
const fifo = (path: string): void => void execFileSync("mkfifo", [path]);
const link = (box: Box, name: string, target: string): void =>
  symlinkSync(target, join(box.home, name));

function reset(base: string): void {
  try {
    chmodSync(join(base, "home"), 0o755);
  } catch {
    // The directory is absent or already writable.
  }
  rmSync(base, { recursive: true, force: true });
}

function build(spec: Case, base: string): Box {
  reset(base);
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work);
  const box = { base, home, work, assets: join(home, spec.assetsAt ?? "assets.yaml") };
  lay(home, spec.home ?? {});
  lay(work, spec.work ?? {});
  if (spec.state !== false) {
    const state = join(home, ".local/state/agent-orchestration");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "host-id"), spec.state ?? HOST, { mode: 0o600 });
  }
  spec.setup?.(box);
  return box;
}

function environment(spec: Case, box: Box): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: box.home,
    LANG: "C.UTF-8",
    [ASSETS]: box.assets,
    ...spec.env?.(box),
  };
  for (const name of spec.unset ?? []) delete env[name];
  return env;
}

function tree(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  const visit = (path: string, name: string): void => {
    const info = lstatSync(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      found[name] = `dir ${mode}`;
      for (const child of readdirSync(path).sort()) visit(join(path, child), join(name, child));
    } else if (info.isSymbolicLink()) found[name] = `link ${readlinkSync(path)}`;
    else if (info.isFile() && name.endsWith(".git/index")) found[name] = `file ${mode} (stat data)`;
    else if (info.isFile())
      found[name] =
        `file ${mode} ${info.mode & 0o444 ? readFileSync(path).toString("latin1") : "(unreadable)"}`;
    else found[name] = `special ${mode}`;
  };
  visit(dir, ".");
  return found;
}

const KEY = '"idempotency_key":"';
function normalize(files: Record<string, string>): Record<string, string> {
  const keys: string[] = [];
  const mask = (text: string): string => {
    const [head = "", ...rest] = text.split(KEY);
    return (
      head +
      rest
        .map((part) => {
          const key = part.slice(0, 32);
          assert.match(key, rx`^[0-9a-f]{32}\Z`);
          keys.push(key);
          return `${KEY}<key>${part.slice(32)}`;
        })
        .join("")
    );
  };
  const out = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, mask(text)]));
  assert.equal(new Set(keys).size, keys.length, "idempotency keys must be unique");
  return out;
}

function ledgerText(files: Record<string, string>): string {
  return (files["home/ledger.jsonl"] ?? "").replace(rx`^file [0-7]+ `, "");
}

function descriptors(): number {
  return readdirSync("/proc/self/fd").length;
}

function play(
  spec: Case,
  base: string,
  port: boolean,
): { results: Outcome[]; files: ReturnType<typeof tree> } {
  const box = build(spec, base);
  const env = environment(spec, box);
  const results: Outcome[] = [];
  for (const run of spec.runs) {
    if (!port) {
      const done = spawnSync(orch.file, [...orch.lead, ...run], {
        cwd: box.work,
        encoding: "utf8",
        env,
      });
      results.push({ code: done.status, stdout: done.stdout, stderr: done.stderr });
      continue;
    }
    const [command = "", ...argv] = run;
    const input: LedgerMutationEnv = { cwd: box.work, assetsPath: box.assets, env, skillVersion };
    const before = descriptors();
    const result = runLedgerMutation(command, argv, input);
    assert.equal(descriptors(), before, "no descriptor may leak");
    results.push(
      result.status === "handled"
        ? { code: result.exitCode, stdout: result.stdout, stderr: result.stderr }
        : { code: null, stdout: "defer", stderr: result.reason },
    );
  }
  return { results, files: tree(base) };
}

const cases: Case[] = [
  // happy paths: select
  c("select by a reviewer", [sel()], {
    has: rx`^\{"ts":"2026-01-01T00:00:00\+00:00","event":"select","repo":"r","surface":"subagent","complexity":"trivial","risk":"low","provider":"openai","model":"gpt","effort":"low","ui":false,"reviewer":null,"outcome":null,"findings":null,"role":"reviewer","service_tier":"default","quota_multiplier":1,"host_id":"0123456789abcdef0123456789abcdef","idempotency_key":"[0-9a-f]{32}","skill_version":"\d+\.\d+\.\d+"\}\n\Z`,
  }),
  c("select with every optional flag", [
    sel(
      { outcome: "rework" },
      "--ui",
      "--reviewer",
      "abc",
      "--findings",
      "0",
      "--unflagged",
      "2",
      "--provisional",
      "--surface",
      "conversation",
      "--failure-class",
      "tool",
    ),
  ]),
  c("select by an orchestrator", [sel({ role: "orchestrator" }, "--surface", "conversation")]),
  c("select with flags glued by =", [
    "log --repo=r --complexity=frontier --risk=medium --provider=p --model=m"
      .split(" ")
      .concat(["--effort=max", "--role=reviewer", "--now=2026-03-04T05:06:07Z"]),
  ]),
  c("select defaults the event and the role", [args({ event: null })]),
  c("select with quotes and a backslash", [sel({ model: 'a"b\\c', effort: "x/y" })], {
    has: rx`"model":"a\\"b\\\\c","effort":"x\/y"`,
  }),
  c("select with names that are object keys", [
    sel({ model: "__proto__", provider: "constructor" }),
  ]),
  c("select with a long value", [sel({}, "--reviewer", "w".repeat(500))]),
  c("select with a positive offset", [sel({ now: "2026-12-31T23:59:59+05:30" })], {
    has: rx`"ts":"2026-12-31T23:59:59\+05:30"`,
  }),
  c("select with a zero offset spelled -00:00", [sel({ now: "2026-06-01T10:00:00-00:00" })], {
    has: rx`"ts":"2026-06-01T10:00:00\+00:00"`,
  }),
  c("select in the last second of a leap day", [sel({ now: "2028-02-29T23:59:59Z" })]),
  // happy paths: complete
  c("complete without a select", [fin()]),
  c("complete defaults the role to unknown", [fin({ role: null })], {
    has: rx`"select_missing":true,"role":"unknown"`,
  }),
  c("complete by an implementer outside git", [fin({ role: "implementer" })]),
  c("complete with outcome failed and its class", [
    fin({ outcome: "failed" }, "--failure-class", "infra"),
  ]),
  c("complete with outcome quota and its class", [
    fin({ outcome: "quota" }, "--failure-class", "quota"),
  ]),
  c("complete with outcome stall and its class", [
    fin({ outcome: "stall" }, "--failure-class", "unknown"),
  ]),
  c("complete with outcome rework", [fin({ outcome: "rework" })]),
  c("complete with findings", [fin({}, "--findings", "12", "--ui")]),
  // happy paths: several rows, existing files and host identity
  c("two different rows append in order", [sel(), fin()]),
  c("the same command twice appends twice", [sel(), sel()], {
    has: rx`^(?:\{.*"event":"select".*\n){2}\Z`,
  }),
  c("an interrupted row gets its newline back", [sel()], {
    home: { "ledger.jsonl": '{"half":' },
    has: rx`^\{"half":\n\{"ts":"2026-01-01T00:00:00\+00:00"`,
  }),
  c("a complete row is not touched", [sel()], { home: { "ledger.jsonl": ledgerRow + "\n" } }),
  c("corrupt rows are left alone", [sel()], {
    home: { "ledger.jsonl": "not json\n" + ledgerRow + "\n\u0000\n[1]\n" },
  }),
  c("an empty ledger file", [sel()], { home: { "ledger.jsonl": "" } }),
  c("a lock file that already exists", [sel()], { home: { "ledger.jsonl.lock": "" } }),
  c("rotated archives next to the ledger", [sel()], {
    home: { "ledger.jsonl.archive-0000000000000001": ledgerRow + "\n" },
  }),
  c("the ledger just under the rotation size", [sel()], {
    setup: (box) => {
      writeFileSync(join(box.home, "ledger.jsonl"), "");
      truncateSync(join(box.home, "ledger.jsonl"), 2 * 1024 * 1024 - 1);
    },
  }),
  c("a host identity from AO_HOST_ID", [sel()], {
    state: false,
    env: () => ({ AO_HOST_ID: "host.A-1_b" }),
  }),
  c("a host identity below XDG_STATE_HOME", [sel()], {
    state: false,
    env: (box) => ({ XDG_STATE_HOME: join(box.base, "xdg") }),
    setup: (box) => {
      mkdirSync(join(box.base, "xdg/agent-orchestration"), { recursive: true });
      writeFileSync(join(box.base, "xdg/agent-orchestration/host-id"), "feedbeef\n");
    },
  }),
  c("a host identity without a final newline", [sel()], { state: "abc123" }),
  c("an unrelated sibling file is left alone", [sel()], {
    home: { "notes.txt": "keep\n", "plans/x.md": "# plan\n" },
  }),
  // happy paths: the implementer anchors the checkout
  c("implementer select in a checkout", [args({})], {
    setup: checkout,
    has: rx`"role":"implementer","checkout_head":"[0-9a-f]{40}","service_tier"`,
  }),
  c("implementer complete in a checkout", [fin({ role: "implementer" })], {
    setup: checkout,
    has: rx`"role":"implementer","checkout_head":"[0-9a-f]{40}","service_tier"`,
  }),
  c("a reviewer in a checkout has no anchor", [sel()], {
    setup: checkout,
    has: rx`"role":"reviewer","service_tier"`,
  }),
  c("an empty repository has no HEAD", [args({})], {
    setup: (box) => git(box, "init", "-q", "-b", "main"),
    has: rx`"role":"implementer","service_tier"`,
  }),
  // refusals decided before any write
  c("select without selection flags", [
    args({ complexity: null, risk: null, provider: null, model: null, effort: null }),
  ]),
  c("select with two flags missing", [args({ provider: null, effort: null })]),
  c("select refusal needs no host identity", [args({ model: null })], { state: false }),
  c("complete without all selection flags", [fin({ provider: null, effort: null })]),
  c("refusals leave an existing ledger alone", [args({ model: null })], {
    home: { "ledger.jsonl": ledgerRow + "\n" },
  }),
  // the read-first handlers still answer
  c("history in an empty sandbox", [["history"]]),
  c("ledger-check in an empty sandbox", [["ledger-check"]]),
  c("a friction note without a ref", [["log", "--event", "friction", "--note", "x"]]),
  c("a missing checkout", [["log", "--repo-dir", "no/such"]]),
  // fail closed: host identity
  d("no host identity yet", [sel()], { state: false }),
  d("a host identity with a space", [sel()], { state: "two words\n" }),
  d("an empty host identity", [sel()], { state: "" }),
  d("two lines of host identity", [sel()], { state: "abc\ndef\n" }),
  d("a host identity that is too long", [sel()], { state: "a".repeat(129) + "\n" }),
  d("a non-ASCII host identity", [sel()], { state: "caf\u00e9\n" }),
  d("a host identity that is a directory", [sel()], {
    state: false,
    setup: (box) =>
      mkdirSync(join(box.home, ".local/state/agent-orchestration/host-id"), { recursive: true }),
  }),
  d("a host identity that is a FIFO", [sel()], {
    state: false,
    setup: (box) => {
      mkdirSync(join(box.home, ".local/state/agent-orchestration"), { recursive: true });
      fifo(join(box.home, ".local/state/agent-orchestration/host-id"));
    },
  }),
  d("a dangling host identity link", [sel()], {
    state: false,
    setup: (box) => {
      mkdirSync(join(box.home, ".local/state/agent-orchestration"), { recursive: true });
      symlinkSync("gone", join(box.home, ".local/state/agent-orchestration/host-id"));
    },
  }),
  d("a bad AO_HOST_ID", [sel()], { env: () => ({ AO_HOST_ID: "a b" }) }),
  d("a relative XDG_STATE_HOME", [sel()], { env: () => ({ XDG_STATE_HOME: "rel" }) }),
  d("no HOME at all", [sel()], { unset: ["HOME"], state: false }),
  // fail closed: assets and ledger state
  d("assets.yaml present", [sel()], { home: { "assets.yaml": "providers: []\n" } }),
  d("assets.yaml is a dangling link", [sel()], {
    setup: (box) => link(box, "assets.yaml", "gone"),
  }),
  d("assets.yaml is a link to a file", [sel()], {
    home: { "real.yaml": "x: 1\n" },
    setup: (box) => link(box, "assets.yaml", "real.yaml"),
  }),
  d("the assets directory is a file", [sel()], {
    home: { blocker: "not a directory\n" },
    assetsAt: "blocker/assets.yaml",
  }),
  d("a ledger that is a dangling link", [sel()], {
    setup: (box) => link(box, "ledger.jsonl", "gone"),
  }),
  d("a ledger that is a link to a file", [sel()], {
    home: { "real.jsonl": ledgerRow + "\n" },
    setup: (box) => link(box, "ledger.jsonl", "real.jsonl"),
  }),
  d("a ledger that is a link to /dev/zero", [sel()], {
    setup: (box) => link(box, "ledger.jsonl", "/dev/zero"),
  }),
  d("a ledger that is a FIFO", [sel()], { setup: (box) => fifo(join(box.home, "ledger.jsonl")) }),
  d("a ledger that is a directory", [sel()], {
    setup: (box) => mkdirSync(join(box.home, "ledger.jsonl")),
  }),
  d("a ledger at the rotation size", [sel()], {
    setup: (box) => {
      writeFileSync(join(box.home, "ledger.jsonl"), "");
      truncateSync(join(box.home, "ledger.jsonl"), 2 * 1024 * 1024);
    },
  }),
  d("an unreadable ledger", [sel()], {
    skip: root0,
    home: { "ledger.jsonl": ledgerRow + "\n" },
    setup: (box) => chmodSync(join(box.home, "ledger.jsonl"), 0),
  }),
  d("a read-only ledger", [sel()], {
    skip: root0,
    home: { "ledger.jsonl": ledgerRow + "\n" },
    setup: (box) => chmodSync(join(box.home, "ledger.jsonl"), 0o444),
  }),
  d("a read-only assets directory", [sel()], {
    skip: root0,
    setup: (box) => chmodSync(box.home, 0o555),
  }),
  d("a lock file that is a link", [sel()], {
    setup: (box) => link(box, "ledger.jsonl.lock", "gone"),
  }),
  d("a lock file that is a FIFO", [sel()], {
    setup: (box) => fifo(join(box.home, "ledger.jsonl.lock")),
  }),
  d("an order file", [sel()], { home: { "ledger.jsonl.order": "M" } }),
  d("a usage stream", [sel()], { home: { "ledger.jsonl.usage.jsonl": "" } }),
  d("the assets directory is missing", [sel()], {
    setup: (box) => rmSync(box.home, { recursive: true, force: true }),
    state: false,
  }),
  d("GIT_OBJECT_DIRECTORY would be dropped", [args({})], {
    env: () => ({ GIT_OBJECT_DIRECTORY: "/nonexistent" }),
  }),
  d("no explicit ledger location with --now", [sel()], { unset: [ASSETS] }),
  // fail closed: arguments the oracle parses its own way
  d("a NUL in a value", [sel({ model: "a\u0000b" })]),
  d("a non-ASCII value", [sel({ model: "caf\u00e9" })]),
  d("a control character in a value", [sel({ model: "a\tb" })]),
  d("an empty value", [sel({ model: "" })]),
  d("a value starting with a dash", [sel({ model: "-x" })]),
  d("a repeated flag", [sel({}, "--model", "again")]),
  d("an abbreviated flag", [["log", "--rep", "r"]]),
  d("a prototype name as a flag", [sel({}, "--__proto__", "x")]),
  d("a constructor flag", [sel({}, "--constructor", "x")]),
  d("a positional", [sel({}, "extra")]),
  d("--help", [["log", "--help"]]),
  ...[
    "--ref X|--ledger l.jsonl|--assets a.yaml|--dry-run|--idempotency-key k|--requested a:b@c",
    "--effective a:b@c|--run-id R|--rubric size=1|--service-tier fast|--surface-rule r",
    "--failure-stage dispatch|--full|--handback|--repo-dir .|--catalog c.yaml|--json",
  ]
    .flatMap((group) => group.split("|"))
    .map((flags) => d(`unsupported ${flags.split(" ")[0]}`, [sel({}, ...flags.split(" "))])),
  d("an event that is not an attempt", [["log", "--event", "revert", "--ref", "x"]]),
  d("a bad choice for --risk", [sel({ risk: "extreme" })]),
  d("a bad choice for --role", [sel({ role: "boss" })]),
  d("a handback outcome", [fin({ outcome: "incomplete" })]),
  d("a failed outcome without a class", [fin({ outcome: "failed" })]),
  d("a quota outcome without a class", [fin({ outcome: "quota" })]),
  d("no repository", [sel({ repo: null })]),
  ...["a/b", ".hidden", "a b", "a".repeat(81), "..", "-r", "r\n"].map((repo) =>
    d(`repository ${JSON.stringify(repo)}`, [sel({ repo })]),
  ),
  ...["-1", "+1", "01", "1.5", "abc", "1234567890", " 1"].map((count) =>
    d(`findings ${JSON.stringify(count)}`, [sel({ findings: count })]),
  ),
  ...[
    "2026-01-01|2026-01-01T00:00:00|2026-01-01 00:00:00+00:00|2026-01-01T00:00:00.5+00:00",
    "2026-01-01T00:00:00z|2026-13-01T00:00:00Z|2026-02-29T00:00:00Z|2026-01-01T24:00:00Z",
    "2026-01-01T00:60:00Z|2026-01-01T00:00:60Z|2026-01-01T00:00:00+24:00|0000-01-01T00:00:00Z",
    "2026-01-01T00:00:00+00:60|0999-01-01T00:00:00Z|20260101T000000Z|yesterday",
  ]
    .flatMap((group) => group.split("|"))
    .map((now) => d(`--now ${now}`, [sel({ now })])),
  d("a state-changing command that is not ported", [["report", "--event", "e", "--kind", "ack"]]),
];

for (const spec of cases) {
  await test(spec.name, () => {
    if (spec.skip === true) return; // permission bits do not bind root
    const base = mkdtempSync(join(tmpdir(), "ledger-mut-"));
    const box = join(base, "box");
    try {
      const port = play(spec, box, true);
      if (spec.defers === true) {
        assert.ok(
          port.results.every((outcome) => outcome.stdout === "defer"),
          JSON.stringify(port.results),
        );
        const untouched = build(spec, box);
        assert.deepEqual(tree(box), port.files, "a defer must not write");
        assert.equal(untouched.base, box);
        return;
      }
      const python = play(spec, box, false);
      assert.deepEqual(port.results, python.results);
      assert.deepEqual(normalize(port.files), normalize(python.files));
      if (spec.has !== undefined) assert.match(ledgerText(python.files), spec.has);
    } finally {
      reset(box);
      rmSync(base, { recursive: true, force: true });
    }
  });
}

await test("a row without --now carries the local clock like the oracle", () => {
  const base = mkdtempSync(join(tmpdir(), "ledger-mut-"));
  const box = join(base, "box");
  const spec = c("clock", [sel({ now: null })]);
  try {
    const stamps = [true, false].map((port) => {
      const ran = play(spec, box, port);
      assert.equal(ran.results[0]?.code, 0, JSON.stringify(ran.results));
      return (JSON.parse(readFileSync(join(box, "home/ledger.jsonl"), "utf8")) as { ts: string })
        .ts;
    });
    for (const stamp of stamps) {
      assert.match(stamp, rx`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\Z`);
      assert.ok(Math.abs(Date.parse(stamp) - Date.now()) < 120_000, stamp);
    }
    assert.equal(stamps[0]?.slice(19), stamps[1]?.slice(19), "same UTC offset");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("the dispatcher answers the six ledger commands and defers every other command", () => {
  const input = (env: Record<string, string>): LedgerMutationEnv => ({
    cwd: tmpdir(),
    assetsPath: join(tmpdir(), "no-such-dir", "assets.yaml"),
    env,
    skillVersion,
  });
  for (const command of ["log", "history", "report", "ledger-check", "handback", "digest", "plan"])
    assert.equal(
      runLedgerMutation(command, ["--no-such-flag"], input({})).status,
      "defer",
      command,
    );
  const bad = { ...input({}), skillVersion: "v1" };
  assert.equal(runLedgerMutation("log", sel().slice(1), bad).status, "defer");
});
