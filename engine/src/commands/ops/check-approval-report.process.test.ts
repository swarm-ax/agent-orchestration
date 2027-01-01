import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runOpsCommand } from "./entry.ts";

const oracle = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const base = "providers:\n  - {id: acme, policy: avoid}\n";
const config = (prefs: string): string => base + "preferences:\n" + prefs;
const long = JSON.stringify("bad é".repeat(90));
const approvals = (emergency: string, fast = "[]"): string =>
  config(`  approved_emergency: ${emergency}\n  approved_fast: ${fast}\n`);

// Each event replaces the assets on both sides. The report may read catalog and assets.
// Error and defer routes must return without reading host reports, taking locks or writing files.
const routes = [
  {
    name: "empty binding takes precedence over invalid backstop and extra fields",
    assets: approvals(
      "[{target: 'acme:*', until: next-reset, bound: [], backstop: wrong, extra: 1}]",
    ),
    exit: 1,
  },
  {
    name: "canonical provider binding matches a sample without a reading value",
    assets: approvals(
      `[{target: 'acme:*', until: next-reset, bound: [{scope: "('acme', None, '')", used_percent: 80}]}]`,
    ),
    exit: 0,
  },
  {
    name: "valid syntax but stale scope reports only the target",
    assets: approvals(
      `[{target: 'acme:*', until: next-reset, bound: [{scope: "('acme', None, 'old')", used_percent: 80}]}]`,
    ),
    exit: 1,
  },
  ...[
    ["not a tuple", "{scope: '[acme, None, 3600]', used_percent: 80}"],
    ["noncanonical tuple", `{scope: "('acme',None,3600)", used_percent: 80}`],
    ["boolean usage", `{scope: "('acme', None, 3600)", used_percent: true}`],
    ["invalid reading keys", `{scope: "('acme', None, 3600)", observed_at: later}`],
    [
      "invalid reading timestamp",
      `{scope: "('acme', None, 3600)", resets_at: '2030-01-01T12:59:60Z'}`,
    ],
    [
      "duplicate canonical scopes",
      `{scope: "('acme', None, 3600)", used_percent: 80}, {scope: "('acme', None, 3600)", used_percent: 0}`,
    ],
  ].map(([name, bound]) => ({
    name: `invalid binding: ${name}`,
    assets: approvals(`[{target: 'acme:*', until: next-reset, bound: [${bound}]}]`),
    exit: 1 as const,
  })),
  ...(
    [
      ["a partitioned summary is not a binding", "None, 3600", 1],
      ["an informational group window is not a binding", "'q', 3600", 1],
      ["two equivalent readings retain their original labels", "'q', 'weekly'", 0],
      ["the canonical duration does not match two equivalent readings", "'q', 604800", 1],
    ] as const
  ).map(([name, scope, exit]) => ({
    name,
    assets: approvals(
      `[{target: 'acme:*', until: next-reset, bound: [{scope: "('acme', ${scope})", used_percent: 80}]}]`,
    ).replace(
      "policy: avoid",
      "policy: avoid, window: 1h, groups: [{name: q, windows: [{window: 1h, informational: true}, {window: weekly}, {window: 7d}]}]",
    ),
    exit,
  })),
  {
    name: "an emergency model matches its group through an alias",
    assets: approvals(
      `[{target: claude-opus-5-5, until: next-reset, bound: [{scope: "('acme', 'q', 3600)", used_percent: 80}]}]`,
    ).replace(
      "policy: avoid",
      "policy: avoid, groups: [{name: q, models: [Claude Opus 5.5], window: 1h}]",
    ),
    exit: 0,
  },
  {
    name: "base validation does not resolve provider aliases",
    assets: approvals(
      "[]",
      `[{target: alias, until: next-reset, bound: [{scope: "('acme', None, '')", used_percent: 80}]}]`,
    ).replace("policy: avoid", "policy: avoid, aliases: [alias]"),
    exit: 1,
  },
  {
    name: "unknown reset window is advisory",
    assets: approvals("[{target: 'acme:*', until: reset:custom}]"),
    exit: 0,
  },
  {
    name: "mixed-case standard windows and equivalent sampled durations",
    assets: approvals(
      "[{target: 'acme:*', until: reset:WEEKLY}, {target: 'acme:*', until: reset:60m}]",
    ).replace("policy: avoid", "policy: avoid, window: 1h"),
    exit: 0,
  },
  ...[false, true].map((full) => ({
    name: `deduplicate, sort and render unknown windows with full=${full}`,
    assets: approvals(
      `[${Array.from({ length: 12 }, (_, i) => `{target: 'missing:*', until: reset:long_custom_window_${11 - i}}`).join(", ")}, {target: 'missing:*', until: reset:long_custom_window_1}]`,
      "[{target: acme, until: reset:custom}]",
    ),
    full,
    exit: 0 as const,
  })),
  {
    name: "offset time with a space is valid",
    assets: approvals("[{target: 'acme:*', until: 2030-01-01 00:00:00+00:00}]"),
    exit: 0,
  },
  {
    name: "ISO week date with an offset is valid",
    assets: approvals("[{target: 'acme:*', until: '2030-W01-1T1200+00'}]"),
    exit: 0,
  },
  {
    name: "compact seconds followed directly by a fraction",
    assets: approvals("[{target: 'acme:*', until: '20300101T12345678Z'}]"),
    exit: 0,
  },
  {
    name: "invalid offset clock reports its field",
    assets: approvals("[{target: 'acme:*', until: '2030-01-01T01:99:00+00:00'}]"),
    exit: 1,
  },
  {
    name: "invalid backstop reports its field",
    assets: approvals("[{target: 'acme:*', until: next-reset, backstop: '2030-02-30T00:00:00Z'}]"),
    exit: 1,
  },
  ...["23:59:59.999999", "00:00:00", "00:00:00.000001"].map((time, i) => ({
    name: `bound approval at backstop ${time}`,
    assets: approvals(
      "[]",
      `[{target: acme, until: next-reset, backstop: "2026-12-${i === 0 ? 29 : 30} ${time}+00:00", bound: [{scope: "('acme', None, '')", used_percent: 80}]}]`,
    ).replace("policy: avoid", "probe: {kind: codex}"),
    fastConfig: true,
    exit: 0 as const,
  })),
  ...(
    [
      [
        "an active approval renders ISO week-date expiration",
        '{target: acme, until: "2026-W53-4T2200+01"}',
      ],
      [
        "an unbound next-reset approval never authorizes a fast tier",
        "{target: acme, until: next-reset}",
      ],
      [
        "a recognized reset window alone never authorizes a fast tier",
        "{target: acme, until: 'reset:weekly'}",
      ],
    ] as const
  ).map(([name, entry]) => ({
    name,
    assets: approvals("[]", `[${entry}]`).replace("policy: avoid", "probe: {kind: codex}"),
    fastConfig: true,
    exit: 0 as const,
  })),
  { name: "empty harnesses map is valid", assets: base + "harnesses: {}\n", exit: 0 },
  ...[
    ["bare key on a clean file", base, ""],
    ["explicit null on a clean file", base, " null"],
    ["invalid group name", "providers: [{id: acme, groups: [{name: true}]}]\n", ""],
    ["non-list approval", approvals("null"), ""],
    ["invalid approval timestamp", approvals("[{target: 'acme:*', until: 2030-01-01}]"), ""],
    ["invalid target", approvals("[nope]"), " null"],
    ["escalation error", config("  escalation: {max: 9}\n"), ""],
    ["overlap error", config("  plans: {overlap: wrong}\n"), ""],
  ].map(([name, assets, value]) => ({
    name: `null harnesses with ${name}`,
    assets: `${assets}harnesses:${value}\n`,
    exit: "defer" as const,
    oracleError: "error: assets.harnesses: must be a map",
  })),
  { name: "clean grants", assets: approvals("['acme:*', 'absent:*']", "[acme, absent]"), exit: 0 },
  { name: "non-list and null", assets: approvals("acme", "null"), exit: 1 },
  { name: "long Unicode and escaped strings", assets: approvals(`[${long}, "no\\tway"]`), exit: 1 },
  { name: "full long errors", assets: approvals(`[${long}]`), full: true, exit: 1 },
  {
    name: "entry order and special retry",
    assets: approvals(
      "[1, {target: nope}, {when: {role: []}}, nope]",
      "[{target: acme, tier: bad}]",
    ),
    exit: 1,
  },
  {
    name: "validation precedence inside an entry",
    assets: approvals(
      "[{target: nope, when: {risk: [extreme]}, extra: 1}, {until: null}, {backstop: never}, {when: {min_headroom: true}}, {when: null}]",
    ),
    exit: 1,
  },
  { name: "error cap", assets: approvals(`[${Array(12).fill("nope").join(", ")}]`), exit: 1 },
  {
    name: "full error list",
    assets: approvals(`[${Array(12).fill("nope").join(", ")}]`),
    full: true,
    exit: 1,
  },
  {
    name: "combined read, provider, approval, preference and escalation errors",
    assets:
      "providers:\n  - id: acme\n    policy: wrong\n    groups:\n      - {name: q, models: 1}\n" +
      "preferences:\n  models: null\n  approved_fast: [bad target]\n  report_acks: 7\n  escalation: {max: 9}\n",
    exit: 1,
  },
  {
    name: "truthy and falsy group names with inherited provider policy",
    assets:
      "providers:\n  - id: acme\n    policy: wrong\n    groups: [{name: true}, {name: 0}, {name: [q], models: 1}]\n",
    exit: 1,
  },
  {
    name: "binding-looking text preserves Python's action precedence",
    assets: approvals('["(invalid binding: x"]'),
    exit: 1,
  },
  { name: "reset margin", assets: config("  approvals: {reset_drop_margin: 0}\n"), exit: 1 },
  {
    name: "combined escalation namespace and process errors",
    assets: config(
      "  approved_fast: [bad target]\n  escalation: wrong\n  report_acks: 7\n  plans: {overlap: wrong}\n  orchestrator: {max_escalations: 8, unflagged_findings: 0}\n",
    ),
    exit: 1,
  },
  {
    name: "structural retro repair takes precedence",
    assets: approvals("[nope]") + "  retro: invalid\n",
    exit: 1,
  },
  {
    name: "nonprintable retry path defers",
    path: "a\tb.yaml",
    assets: approvals("[nope]"),
    exit: "defer",
  },
  { name: "unsupported YAML defers", assets: "preferences: &prefs {}\n", exit: "defer" },
] as const;

function snapshot(dir: string): unknown {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).map((file) =>
    file.isDirectory()
      ? file.name
      : [file.name, readFileSync(join(file.parentPath, file.name), "hex")],
  );
}

await test("approval report routes match Python for the same assets replacements", () => {
  const interpreter = spawnSync("python3", ["-I", "-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(interpreter.error);
  assert.equal(interpreter.status, 0, interpreter.stderr);
  const root = mkdtempSync(join(tmpdir(), "check-approval-report-"));
  const tsDir = join(root, "ts");
  const pyDir = join(root, "py");
  try {
    for (const dir of [tsDir, pyDir]) mkdirSync(dir);
    for (const route of routes) {
      const path = "path" in route ? route.path : "owner's assets.yaml";
      const argv = ["--assets", path, "--now", "2026-12-30T00:00:00Z"];
      if ("full" in route && route.full) argv.push("--full");
      for (const dir of [tsDir, pyDir]) {
        writeFileSync(join(dir, path), route.assets);
        const codex = join(dir, ".codex");
        if ("fastConfig" in route) {
          mkdirSync(codex, { recursive: true });
          writeFileSync(join(codex, "config.toml"), 'service_tier = "fast"\n');
        } else rmSync(codex, { recursive: true, force: true });
        // A malformed lockfile would cause native check to defer if it reached the host reports.
        const lock = join(dir, "skills-lock.json");
        if (route.exit === 1) writeFileSync(lock, "{");
        else rmSync(lock, { force: true });
      }
      const before = snapshot(tsDir);
      assert.deepEqual(snapshot(pyDir), before);
      const env = (cwd: string) => ({ HOME: cwd, PATH: "", _AO_HANDED_OFF: "1" });
      const actual = guardDefer(["check", ...argv], () =>
        runOpsCommand("check", argv, { cwd: tsDir, env: env(tsDir) }),
      );
      if (route.exit === "defer") {
        assert.equal(actual.status, "defer", route.name);
      }
      if (route.exit !== "defer" || "oracleError" in route) {
        const python = spawnSync(
          interpreter.stdout.trim(),
          ["-I", "-B", oracle, "check", ...argv],
          {
            cwd: pyDir,
            env: env(pyDir),
            encoding: "utf8",
            timeout: PROCESS_HANG_TIMEOUT_MS,
          },
        );
        assert.ifError(python.error);
        if ("oracleError" in route) {
          assert.equal(python.status, 1, route.name);
          assert.equal(python.stderr, "", route.name);
          assert.ok(python.stdout.split("\n").includes(route.oracleError), route.name);
        } else {
          assert.equal(python.status, route.exit, python.stderr + python.stdout);
          assert.deepEqual(
            actual,
            {
              status: "handled",
              exitCode: python.status,
              stdout: python.stdout.replaceAll(pyDir, tsDir),
              stderr: python.stderr,
            },
            route.name,
          );
        }
      }
      assert.deepEqual(snapshot(tsDir), before, route.name);
      assert.deepEqual(snapshot(pyDir), before, route.name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
