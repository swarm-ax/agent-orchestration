// Differential parity of the ported `check` against `python3 -I orch.py check`: what the port
// handles must match byte for byte apart from TS retirement warnings.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runOpsCommand } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
type Case = {
  name: string;
  args?: string[];
  files?: Record<string, string>;
  env?: Record<string, string>;
};

const assets = (body: string): Partial<Case> => ({
  args: ["--assets", "a.yaml"],
  files: { "work/a.yaml": body },
});
const prefs = (body: string): Partial<Case> => assets(`preferences:\n  ${body}\n`);
const providers = (...rows: string[]): Partial<Case> =>
  assets(`providers:\n${rows.map((row) => `  - ${row}\n`).join("")}`);
const handled = (name: string, extra: Partial<Case>): Case => ({ name, ...extra });

const cases: Case[] = [
  handled("a different harness cannot supply standard tiers via a scoped alias", {
    args: ["--assets", "a.yaml", "--catalog", "catalog.yaml"],
    env: { AGENT_ORCHESTRATION_HARNESS: "t3" },
    files: {
      "work/a.yaml": "providers: [{id: custom, aliases: {codex: [claude]}}]\n",
      "work/catalog.yaml": "quirks: {custom: {standard_service_tiers: [fast]}}\nmodels: []\n",
      "home/.claude/settings.json": '{"fastMode":true}',
    },
  }),
  handled("default Codex account uses the canonical pool's standard tiers", {
    args: ["--assets", "a.yaml", "--catalog", "catalog.yaml"],
    files: {
      "work/a.yaml": "providers: [{id: custom, aliases: [codex]}]\n",
      "work/catalog.yaml": "quirks: {custom: {standard_service_tiers: [priority]}}\nmodels: []\n",
      "home/.codex/config.toml": 'service_tier = "priority"',
    },
  }),
  handled("default Claude account uses the canonical pool's standard tiers", {
    args: ["--assets", "a.yaml", "--catalog", "catalog.yaml"],
    files: {
      "work/a.yaml": "providers: [{id: custom, aliases: [claude]}]\n",
      "work/catalog.yaml": "quirks: {custom: {standard_service_tiers: [fast]}}\nmodels: []\n",
      "home/.claude/settings.json": '{"fastMode":true}',
    },
  }),
  handled("Claude pool overrides the default account", {
    args: ["--assets", "a.yaml"],
    files: {
      "work/a.yaml":
        "providers: [{id: custom, probe: {kind: claude, config_dir: './pool a'}}]\npreferences: {approved_fast: [custom]}\n",
      "work/pool a/settings.json": '{"fastMode":true}',
      "home/.claude/settings.json": '{"fastMode":true}',
    },
  }),
  handled("Codex repairs precede Claude repairs", {
    args: ["--assets", "a.yaml"],
    files: {
      "work/a.yaml": "providers: [{id: claude}, {id: codex}]\n",
      "home/.claude/settings.json": '{"fastMode":true}',
      "home/.codex/config.toml": 'service_tier="fast"',
    },
  }),
  handled("Claude fast is standard for the configured backend", {
    args: ["--assets", "a.yaml", "--catalog", "catalog.yaml"],
    files: {
      "work/a.yaml": "providers: []\n",
      "work/catalog.yaml": "quirks: {claude: {standard_service_tiers: [FAST]}}\nmodels: []\n",
      "home/.claude/settings.json": '{"fastMode":true}',
    },
  }),
  handled("only a top-level boolean enables fast mode", {
    args: ["--assets", "a.yaml"],
    files: {
      "work/a.yaml": "providers: []\n",
      "home/.claude/settings.json": '{"fastMode":1,"nested":{"fastMode":true}}',
    },
  }),

  ...[
    "groups: 5",
    "groups: [5]",
    "groups: {a: 1}",
    "policy: []",
    "policy: {a: 1}",
    "policy: null",
    "groups: [{name: sample, models: 5}]",
    "groups: [{name: sample, models: [5]}]",
    "groups: [{name: sample, models: [{id: sample}], policy: avoid}]",
    "status: unknown",
    "service_tier: turbo",
    "service_tier: null",
    "max_concurrent: false",
    "max_concurrent: null",
    "groups: [{name: sample, policy: other, status: bogus}]",
    "policy: []\n    groups: [{name: inherited}, {name: explicit, policy: normal}]",
    "policy: other\n    status: bad\n    service_tier: slow\n    max_concurrent: 0\n    groups: [{name: g, status: bad}]\n    tpm_limit: -1",
    "tpm_limit: 0",
  ].map((value) => handled(value, providers(`id: pool-a\n    ${value}`))),
  handled("case-folded pool ID", providers("{id: pool-a}", "{id: Pool-A}")),
  handled(
    "invalid model avoid map",
    assets(
      "preferences: {models: null}\nharnesses: {t3: {preferences: {dispatch: {verify: check}}}}\n",
    ),
  ),
  ...["[false]", "'engine-b'", "null", "['']"].map((value) =>
    handled(`avoid ${value}`, prefs(`models: {avoid: ${value}}`)),
  ),
  handled("aliases that are not a map", prefs("ledger: {repo_aliases: [a]}")),
  handled(
    "invalid production and reporting preferences",
    assets(
      "preferences:\n  owner_language: 123\n  report_acks: maybe\n  prod_changes: bogus\n  prod_window_override: bogus\n",
    ),
  ),
  handled("invalid overlap mode", prefs("plans: {overlap: bogus}")),
  handled("null overlap mode", prefs("plans: {overlap: null}")),
  handled("invalid design block count", prefs("select: {count_design_blocks: maybe}")),
  handled("invalid board reminder", prefs("board: {owner_question_reminder_hours: tomorrow}")),
  handled(
    "invalid review settings",
    prefs(
      "review: {after_cap_blocking: [other], after_cap_nonblocking: [accepted-risk], max_self_passes: -1}",
    ),
  ),
  handled(
    "authorized review exception",
    prefs(
      "review: {authorized_exceptions: [{repo: example, ref: task, base: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, head: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, approval: https://github.com/o/r/pull/1#issuecomment-9}]}",
    ),
  ),
  handled(
    "strict harness preferences",
    assets(
      "preferences: {review: {cross_family_high_risk: strict}}\nharnesses: {t3: {preferences: {review: {cross_family_high_risk: strict}}}}\n",
    ),
  ),
  handled("invalid cross-family review", prefs("review: {cross_family_high_risk: maybe}")),
  handled(
    "invalid scoped severity",
    assets("harnesses: {demo: {preferences: {severity_scale: {P0: partial}}}}\n"),
  ),
  handled("invalid scoped severity with an active harness", {
    ...assets("harnesses: {demo: {preferences: {severity_scale: {P0: partial}}}}\n"),
    env: { AGENT_ORCHESTRATION_HARNESS: "demo" },
  }),
  handled(
    "invalid retro preferences",
    prefs("retro: {max_groups_per_day: 0, min_gap_hours: -5, bypass_severity: P1}"),
  ),
  handled("typo in retro key", prefs("retro: {max_groups_per_day: 1, cap_exempt_severty: off}")),
  handled("long path in a retro typo repair", {
    args: ["--assets", `${"a".repeat(170)}/${"b".repeat(170)}.yaml`],
    files: {
      [`work/${"a".repeat(170)}/${"b".repeat(170)}.yaml`]:
        "preferences: {retro: {cap_exempt_severty: off}}\n",
    },
  }),
  handled("null retro map", prefs("retro: null")),
  handled("invalid retro exempt severity", prefs("retro: {cap_exempt_severity: null}")),
  ...["[]", "{cap_exempt_severity: null}", "{cap_exempt_severty: off}"].map((retro) =>
    handled(
      `scoped retro ${retro}`,
      assets(`harnesses: {demo: {preferences: {retro: ${retro}}}}\n`),
    ),
  ),
  handled("invalid repository cap exemption", {
    ...prefs("retro: {max_groups_per_day: 1}"),
    files: {
      "work/a.yaml": "preferences: {retro: {max_groups_per_day: 1}}\n",
      "work/AGENTS.md":
        '## Orchestration\n- Repo-name: demo-app\n- Retro: {"cap_exempt_severity":null}\n',
    },
  }),
  handled(
    "invalid supervision preferences",
    assets(
      "preferences:\n" +
        "  ledger: {repo_aliases: invalid, daily_timezone: invalid, daily_min_ratio: 1.5, daily_min_baseline_rows: 0}\n" +
        "  tick: {interval_minutes: -5, stall_minutes: zero, stall_minutes_by_work_type: {verification: 0}, max_quiet_ticks: 0, pr_hold_hours: -1, jitter_seconds: -1, signal_timeout_seconds: false, signals: {ram: [check-ram, --max-gb, 32]}}\n" +
        "  board: {stale_hours: -3, language: '123 bad!'}\n  review: {max_rounds: 0}\n",
    ),
  ),
];

function lay(dir: string, spec: Case): Record<string, string> {
  for (const [path, body] of Object.entries(spec.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  for (const name of ["work", "home", "bin"]) mkdirSync(join(dir, name), { recursive: true });
  return {
    HOME: join(dir, "home"),
    PATH: `${join(dir, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    ...spec.env,
  };
}

for (const spec of cases) {
  await test(`check ${spec.name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "check-parity-"));
    try {
      const env = lay(dir, spec);
      const cwd = join(dir, "work");
      const args = spec.args ?? [];
      const port = guardDefer(["check", ...args], () => runOpsCommand("check", args, { cwd, env }));
      const run = spawnSync("python3", ["-I", orch, "check", ...(spec.args ?? [])], {
        cwd,
        env: { ...env, _AO_HANDED_OFF: "1" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.deepEqual(port, {
        status: "handled",
        exitCode: run.status,
        stdout: run.stdout,
        stderr: run.stderr,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const backend of ["claude", "codex"]) {
  await test(`check respects harness-scoped ${backend} aliases in ts and hybrid`, async () => {
    const { testCliEntry } = await import("../../../tooling/test-cli-entry.ts");
    const dir = mkdtempSync(join(tmpdir(), "check-alias-"));
    try {
      const claude = backend === "claude";
      const env = lay(dir, {
        name: backend,
        env: claude ? { T3CODE_THREAD_ID: "x" } : { AGENT_ORCHESTRATION_HARNESS: "t3" },
        files: {
          "work/a.yaml": `providers: [{id: my-${backend}, service_tier: fast, aliases: {codex: [${backend}]}}]\n`,
          ...(claude
            ? { "home/.claude/settings.json": '{"fastMode":true}' }
            : { "home/.codex/config.toml": 'service_tier = "priority"' }),
        },
      });
      const cwd = join(dir, "work");
      const args = ["check", "--assets", "a.yaml"];
      const options = { cwd, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS } as const;
      const python = spawnSync("python3", ["-I", orch, ...args], {
        ...options,
        env: { ...env, _AO_HANDED_OFF: "1" },
      });
      assert.ok(python.stdout.includes(`unapproved fast tier for ${backend}`), python.stdout);
      for (const engine of ["ts", "hybrid"]) {
        const cli = spawnSync(process.execPath, [testCliEntry(), ...args], {
          ...options,
          env: {
            ...env,
            AO_ENGINE: engine,
            AO_PYTHON_CLI: orch,
            AO_HARNESS_DISCOVERY_FILE: "export.json",
            PATH: "",
          },
        });
        assert.deepEqual(
          [cli.status, cli.stdout, cli.stderr],
          [python.status, python.stdout, python.stderr],
          engine,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
