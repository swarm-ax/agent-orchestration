// Differential parity tests for PR 5c-1 (`receipt-lookup.ts`) against `orch.py`, plus an
// `AO_ALLOW_PYTHON=0` end-to-end check on the ported paths.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runDispatchCheck } from "./entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const cli = join(root, "engine/src/cli.ts");
const NOW = "2026-03-02T12:00:00+00:00";
const rung = "claude:claude-opus-5-5@high";

type Fields = Record<string, unknown>;
const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: "x",
  run_id: "sel-1",
  role: "implementer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 1.5, measured_cost: [1, 2.5] } },
  provisional: false,
  ...over,
});
const lines = (...rows: Fields[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");
const stale = { ts: "2026-02-28T11:00:00+00:00" };

function tree(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => !name.split("/").includes(".git"))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const file = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
      return [name, file ? readFileSync(path, "latin1") : "/"];
    });
}

function lay(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

type Case = {
  name: string;
  args?: string[];
  ref?: string;
  now?: string;
  tz?: string;
  tzdir?: string;
  extra?: string[];
  home?: Record<string, string>;
  work?: Record<string, string>;
  links?: Record<string, string>;
  defers?: boolean;
  reason?: string;
  oracleSays?: string;
  noPython?: boolean;
  oracleClock?: string;
};

// Pins the wall clock whose current local offset `orch.py` reads even with `--now`.
const PINNED_CLOCK = `import datetime as d, os, runpy, sys
pin = d.datetime.fromisoformat(sys.argv[1])
d.datetime = type("Pinned", (d.datetime,), {"now": classmethod(lambda c, tz=None: pin.astimezone(tz))})
sys.argv = sys.argv[2:]; sys.path[0] = os.path.dirname(sys.argv[0])
runpy.run_path(sys.argv[0], run_name="__main__")`;

const entryUrl = new URL("./entry.ts", import.meta.url).href;
const runInTz = (args: string[], env: Record<string, string | undefined>, cwd: string) => {
  const code = `import { runDispatchCheck } from ${JSON.stringify(entryUrl)};
const [args, env, cwd] = JSON.parse(process.argv[1]);
console.log(JSON.stringify(runDispatchCheck(args, { cwd, assetsPath: env.AGENT_ORCHESTRATION_ASSETS, repoRoot: cwd, env })));`;
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", code, JSON.stringify([args, env, cwd])],
    { cwd, encoding: "utf8", env, timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as ReturnType<typeof runDispatchCheck>;
};

const tzOffsetMin = (tz: string): number => {
  const run = spawnSync(process.execPath, ["-e", "console.log(new Date().getTimezoneOffset())"], {
    encoding: "utf8",
    env: { ...process.env, TZ: tz },
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(run.status, 0, run.stderr);
  return Number(run.stdout.trim());
};
const nyOffsetMin = tzOffsetMin("America/New_York");
const cstOffsetMin = tzOffsetMin("CST6CDT");
const tzUtc = (offsetMin: number, naive: string, deltaMin: number): string =>
  new Date(Date.parse(`${naive}Z`) + (offsetMin + deltaMin) * 60_000)
    .toISOString()
    .replace(".000Z", "Z");
const nyUtc = (naive: string, deltaMin: number): string => tzUtc(nyOffsetMin, naive, deltaMin);

const cases: Case[] = [
  // Timestamps (receipt `ts`)
  {
    name: "receipt ts date-only",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01" })) },
    noPython: true,
  },
  {
    name: "receipt ts space separator",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01 11:00:00+00:00" })) },
    noPython: true,
  },
  {
    name: "receipt ts fractional seconds (expired)",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:00:00.123456+00:00" })) },
    noPython: true,
  },
  {
    name: "receipt ts sub-millisecond inside TTL reaches next guard",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T12:00:00.000001+00:00" })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "receipt ts compact offset +0000",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:00:00+0000" })) },
    noPython: true,
  },
  {
    name: "receipt ts compact offset +00",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:00:00+00" })) },
  },
  {
    name: "receipt ts 24:00:00 defers cleanly",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T24:00:00+00:00" })) },
    defers: true,
    reason: "timestamp form",
  },
  {
    name: "receipt ts integer YYYYMMDD",
    home: { "ledger.jsonl": lines(receipt({ ts: 20260301 })) },
    noPython: true,
  },
  {
    name: "receipt ts lowercase z defers cleanly",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:00:00z" })) },
    defers: true,
    reason: "timestamp form",
  },
  // `--now` flag
  {
    name: "--now with surrounding ASCII whitespace",
    now: `  ${NOW}  `,
    home: { "ledger.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "--now with compact offset +0000",
    now: "2026-03-02T12:00:00+0000",
    home: { "ledger.jsonl": lines(receipt(stale)) },
  },
  {
    name: "--now with fractional seconds",
    now: "2026-03-02T12:00:00.500000+00:00",
    home: { "ledger.jsonl": lines(receipt(stale)) },
  },
  {
    name: "--now date-only stale",
    now: "2026-03-02",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T12:00:00+00:00" })) },
    noPython: true,
  },
  {
    name: "--now date-only fresh reaches next guard",
    now: "2026-03-02",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T23:59:59+00:00" })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "--now naive local time matches Python when TZ agrees",
    now: "2026-03-02T12:00:00",
    home: { "ledger.jsonl": lines(receipt(stale)) },
  },
  {
    name: "--now naive with non-IANA offset TZ=+05:30 defers cleanly",
    tz: "+05:30",
    now: "2026-03-02T12:00:00",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T12:00:00Z" })) },
    defers: true,
    reason: "timestamp form",
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "--now naive with invalid TZ=Not/A_Zone defers cleanly",
    tz: "Not/A_Zone",
    now: "2026-03-02T12:00:00",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T12:00:00Z" })) },
    defers: true,
    reason: "timestamp form",
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "--now naive with TZDIR set defers cleanly",
    tz: "America/New_York",
    tzdir: "/usr/share/zoneinfo/Etc",
    now: "2026-03-02T12:00:00",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T12:00:00Z" })) },
    defers: true,
    reason: "timestamp form",
  },
  {
    name: "--now naive with non-TZif file TZ=iso3166.tab defers cleanly",
    tz: "iso3166.tab",
    // Python raises on 1 January with this TZ (offset -24 h).
    oracleClock: NOW,
    now: "2026-03-02T12:00:00",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T12:00:00Z" })) },
    defers: true,
    reason: "timestamp form",
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "--now naive with IANA alias TZ=GMT0 works natively (24h30m expired)",
    tz: "GMT0",
    now: "2026-03-02T12:00:00",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-01T11:30:00Z" })) },
    ...(existsSync("/usr/share/zoneinfo/GMT0") ? {} : { defers: true, reason: "timestamp form" }),
  },
  {
    name: "--now naive with IANA alias TZ=CST6CDT works natively (24h30m expired)",
    tz: "CST6CDT",
    now: "2026-03-02T12:00:00",
    home: {
      "ledger.jsonl": lines(
        receipt({ ts: tzUtc(cstOffsetMin, "2026-03-02T12:00:00", -24 * 60 - 30) }),
      ),
    },
    ...(existsSync("/usr/share/zoneinfo/CST6CDT")
      ? {}
      : { defers: true, reason: "timestamp form" }),
  },
  {
    name: "--now naive summer time uses current America/New_York offset (30m fresh)",
    tz: "America/New_York",
    now: "2026-07-01T12:00:00",
    home: { "ledger.jsonl": lines(receipt({ ts: nyUtc("2026-07-01T12:00:00", -30) })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "--now naive summer time uses current America/New_York offset (24h30m expired)",
    tz: "America/New_York",
    now: "2026-07-01T12:00:00",
    home: { "ledger.jsonl": lines(receipt({ ts: nyUtc("2026-07-01T12:00:00", -24 * 60 - 30) })) },
    noPython: true,
  },
  {
    name: "--now naive non-existent DST spring-forward time matches Python",
    tz: "America/New_York",
    now: "2026-03-08T02:30:00",
    home: { "ledger.jsonl": lines(receipt({ ts: nyUtc("2026-03-08T02:30:00", -30) })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "--now naive ambiguous DST fall-back time matches Python",
    tz: "America/New_York",
    now: "2026-11-01T01:30:00",
    home: { "ledger.jsonl": lines(receipt({ ts: nyUtc("2026-11-01T01:30:00", -30) })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  // Exact BigInt microsecond TTL, trailing dot, fractional offset seconds, ISO week dates
  {
    name: "TTL 1h far-future receipt 1us inside window stays valid",
    now: "2300-03-02T12:00:00Z",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 1\n",
      "ledger.jsonl": lines(receipt({ ts: "2300-03-02T11:00:00.000001Z" })),
    },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "TTL 1h far-future receipt at exact boundary expires",
    now: "2300-03-02T12:00:00Z",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 1\n",
      "ledger.jsonl": lines(receipt({ ts: "2300-03-02T11:00:00.000000Z" })),
    },
    noPython: true,
  },
  {
    name: "receipt ts trailing dot is invalid receipt",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T10:00:00." })) },
    noPython: true,
  },
  {
    name: "receipt ts trailing dot before space and offset is invalid receipt",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T10:00:00. Z" })) },
    noPython: true,
  },
  {
    name: "receipt ts fractional zero offset +00:00:00.5 equals 12:00:00Z (fresh)",
    now: "2026-03-02T12:00:00Z",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T12:00:00+00:00:00.5" })) },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "receipt ts fractional zero offset +00:00:00.5 equals 12:00:00Z (future)",
    now: "2026-03-02T11:59:59.900000Z",
    home: { "ledger.jsonl": lines(receipt({ ts: "2026-03-02T12:00:00+00:00:00.5" })) },
    noPython: true,
  },
  {
    name: "receipt ts ISO week date expired",
    now: "2026-03-02T12:00:00Z",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 1\n",
      "ledger.jsonl": lines(receipt({ ts: "2026-W10-1T10:00:00Z" })),
    },
    noPython: true,
  },
  {
    name: "receipt ts ISO week date fresh reaches next guard",
    now: "2026-03-02T12:00:00Z",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 1\n",
      "ledger.jsonl": lines(receipt({ ts: "2026-W10-1T11:30:00Z" })),
    },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  // Path forms
  {
    name: "tilde ledger path expands HOME",
    extra: ["--ledger", "~/l.jsonl"],
    home: { "l.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "lexical parent dir with nonexistent segment",
    extra: ["--ledger", "missing/../l.jsonl"],
    work: { "l.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "dot and double-slash ledger path",
    extra: ["--ledger", "a/./../l.jsonl"],
    work: { "a/keep": "", "l.jsonl": lines(receipt(stale)) },
  },
  {
    name: "symlink before .. still defers safely",
    extra: ["--ledger", "link/../l.jsonl"],
    work: {
      "l.jsonl": lines(receipt(stale)),
      "real/sub/keep": "",
      "real/l.jsonl": lines(receipt()),
    },
    links: { link: "real/sub" },
    defers: true,
    reason: "path form",
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  {
    name: "regular file before sub/.. handles ENOTDIR cleanly",
    extra: ["--ledger", "file/sub/../../ledger.jsonl"],
    work: { file: "", "ledger.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "symlink to regular file before sub/.. still defers safely",
    extra: ["--ledger", "link/sub/../../ledger.jsonl"],
    work: { file: "", "ledger.jsonl": lines(receipt(stale)) },
    links: { link: "file" },
    defers: true,
    reason: "path form",
  },
  // TTL forms
  {
    name: "TTL leading zero 0024",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 0024\n",
      "ledger.jsonl": lines(receipt({ ts: "2026-03-01T12:00:00+00:00" })),
    },
    noPython: true,
  },
  {
    name: "TTL block mapping with other keys",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    tie_margin: 2\n    receipt_ttl_hours: 1\n",
      "ledger.jsonl": lines(receipt({ ts: "2026-03-02T10:00:00+00:00" })),
    },
    noPython: true,
  },
  {
    name: "TTL flow mapping with extra key",
    home: {
      "assets.yaml": "preferences:\n  selection: {receipt_ttl_hours: 1, tie_margin: 2}\n",
      "ledger.jsonl": lines(receipt({ ts: "2026-03-02T10:00:00+00:00" })),
    },
    noPython: true,
  },
  {
    name: "TTL max 2147483647 uses exact BigInt comparison",
    home: {
      "assets.yaml": "preferences:\n  selection:\n    receipt_ttl_hours: 2147483647\n",
      "ledger.jsonl": lines(receipt(stale)),
    },
    defers: true,
    oracleSays: "pass the worker turn ID in --observed or with --worker-run",
  },
  // Policy compatibility
  {
    name: "satisfied Skill-version passes",
    work: { "AGENTS.md": "## Orchestration\n\n- Skill-version: >=0.0.1\n" },
    home: { "ledger.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "duplicate policy bullet warning passes",
    work: { "AGENTS.md": "## Orchestration\n\n- Land: foo\n- Land: bar\n" },
    home: { "ledger.jsonl": lines(receipt(stale)) },
    noPython: true,
  },
  {
    name: "auto_activating policy warning defers in policy-fields.ts",
    work: { "AGENTS.md": "## Orchestration\n\n- High risk: class:auto_activating\n" },
    home: { "ledger.jsonl": lines(receipt(stale)) },
    defers: true,
    reason: "High risk diagnostics",
  },
  // Non-ASCII ref, rung, and provider ID
  {
    name: "non-ASCII ref with stale receipt",
    ref: "caf\u00e9",
    home: { "ledger.jsonl": lines(receipt({ ref: "caf\u00e9", ...stale })) },
    noPython: true,
  },
  {
    name: "non-ASCII rung in stale receipt",
    home: {
      "ledger.jsonl": lines(
        receipt({
          rung: "claud\u00e9:m@high",
          candidates: ["claud\u00e9:m@high"],
          score_breakdown: { "claud\u00e9:m@high": { capability: 1 } },
          ...stale,
        }),
      ),
    },
    noPython: true,
  },
  {
    name: "non-ASCII Latin-1 provider ID in assets",
    home: {
      "assets.yaml": "providers:\n  - id: claud\u00e9\n  - id: codex\n",
      "ledger.jsonl": lines(receipt(stale)),
    },
    noPython: true,
  },
  {
    name: "non-ASCII NBSP ref defers safely",
    ref: "r\u00a0f",
    home: { "ledger.jsonl": lines(receipt(stale)) },
    defers: true,
    reason: "a value holds text Python may read differently",
  },
  {
    name: "invalid non-ASCII rung defers instead of Class B refusal",
    home: {
      "ledger.jsonl": lines(
        receipt({
          rung: "claud\u00e9:m@bad",
          candidates: ["claud\u00e9:m@bad"],
          score_breakdown: { "claud\u00e9:m@bad": { capability: 1 } },
          ...stale,
        }),
      ),
    },
    defers: true,
    reason: "non-ASCII rung",
  },
  {
    name: "unprintable non-ASCII ref defers instead of Class B refusal",
    ref: "r\u00e9f\u0001",
    home: { "ledger.jsonl": lines(receipt(stale)) },
    defers: true,
    reason: "non-ASCII ref",
  },
];

for (const spec of cases) {
  await test(`receipt-lookup parity: ${spec.name}`, () => {
    const sandbox = mkdtempSync("/tmp/receipt-lookup-parity-");
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      lay(home, spec.home ?? {});
      lay(work, spec.work ?? {});
      for (const [name, target] of Object.entries(spec.links ?? {})) {
        mkdirSync(dirname(join(work, name)), { recursive: true });
        symlinkSync(target, join(work, name));
      }
      const tz = spec.tz ?? process.env.TZ;
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_HANDED_OFF: "1",
        ...(tz === undefined ? {} : { TZ: tz }),
        ...(spec.tzdir === undefined ? {} : { TZDIR: spec.tzdir }),
      };
      const args = spec.args ?? [
        "--ref",
        spec.ref ?? "x",
        "--selection",
        "sel-1",
        "--now",
        spec.now ?? NOW,
        ...(spec.extra ?? []),
      ];
      const before = [tree(home), tree(work)];
      const actual =
        spec.tz === undefined && spec.tzdir === undefined
          ? runDispatchCheck(args, {
              cwd: work,
              assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
              repoRoot: work,
              env,
            })
          : runInTz(args, env, work);
      assert.deepEqual([tree(home), tree(work)], before, "the port must not write");
      const clock = spec.oracleClock === undefined ? [] : ["-c", PINNED_CLOCK, spec.oracleClock];
      const expected = spawnSync("python3", [...clock, orch, "dispatch-check", ...args], {
        cwd: work,
        encoding: "utf8",
        input: "",
        timeout: PROCESS_HANG_TIMEOUT_MS,
        env,
      });
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        if (spec.reason !== undefined) assert.equal(actual.reason, spec.reason);
        if (spec.oracleSays !== undefined)
          assert.equal(expected.stdout, `action: ${spec.oracleSays}\n`);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual([tree(home), tree(work)], before, "the oracle must not write");
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      if (spec.noPython === true) {
        const cliRun = spawnSync(process.execPath, [cli, "dispatch-check", ...args], {
          cwd: work,
          encoding: "utf8",
          input: "",
          timeout: PROCESS_HANG_TIMEOUT_MS,
          env: {
            ...env,
            AO_ENGINE: "ts",
            AO_ALLOW_PYTHON: "0",
            AO_NATIVE: "0",
          },
        });
        assert.equal(cliRun.status, expected.status, cliRun.stderr);
        assert.equal(cliRun.stdout, expected.stdout);
        assert.equal(cliRun.stderr, expected.stderr);
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
