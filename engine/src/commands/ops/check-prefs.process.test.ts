// Differential parity of a host's own preferences and runtime against the real Python `check`:
// Accepted values print Python's bytes with any explicitly expected retirement warnings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runtimeNotes } from "./check-runtime.ts";
import { runOpsCommand } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const scripts = join(root, "skills/agent-orchestration/scripts");

// One interpreter for a whole batch: argv is each case's assets file and environment.
const BATCH = `
import contextlib, io, json, os, sys
sys.path.insert(0, sys.argv[1])
import orch
out = []
for path, env in json.load(sys.stdin):
    for name in ("AO_ENGINE", "AO_NATIVE"):
        os.environ.pop(name, None)
    os.environ.update(env)
    sys.argv = ["orch.py", "check", "--assets", path]
    text = io.StringIO()
    errors = io.StringIO()
    with contextlib.redirect_stdout(text), contextlib.redirect_stderr(errors):
        try:
            code = orch.main()
        except SystemExit as exit:
            code = exit.code
    out.append([code or 0, text.getvalue(), errors.getvalue()])
print(json.dumps(out))
`;

type Case = {
  name: string;
  body: string;
  env?: Record<string, string>;
  accepted: boolean;
  retired?: readonly string[];
};

const retiredRules = new Set([
  "ledger.retention_days",
  "ledger.usage_rotate_bytes",
  "ledger.retention_enabled",
  "ledger.session_export_skip_ratio",
  "rebalance",
  "release.notify",
]);

function differential(cases: Case[]): void {
  const dir = mkdtempSync(join(tmpdir(), "check-prefs-"));
  try {
    mkdirSync(join(dir, "work"));
    const base = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const rows = cases.map((spec, at) => {
      const path = join(dir, `${at}.yaml`);
      writeFileSync(path, spec.body);
      return [path, spec.env ?? {}] as const;
    });
    const python = spawnSync("python3", ["-I", "-c", BATCH, scripts], {
      cwd: join(dir, "work"),
      env: base,
      input: JSON.stringify(rows),
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(python.status, 0, python.stderr);
    const answers = JSON.parse(python.stdout) as [number, string, string][];
    for (const [at, spec] of cases.entries()) {
      const [path, env] = rows[at] ?? ["", {}];
      const ctx = { cwd: join(dir, "work"), env: { ...base, ...env } };
      const args = ["--assets", path];
      const port = guardDefer(["check", ...args], () => runOpsCommand("check", args, ctx));
      const [exitCode, stdout, stderr] = answers[at] ?? [-1, "", ""];
      if (spec.accepted) {
        assert.equal(exitCode, 0, spec.name);
        assert.ok(!stdout.includes("retired keys will stop applying"), spec.name);
        const names = (spec.retired ?? []).map((key) => `preferences.${key}`).join(", ");
        const warnings =
          names === ""
            ? ""
            : `warning: retired keys will stop applying; remove from the assets YAML (and any mapping left empty): ${names}\n`;
        assert.deepEqual(
          port,
          {
            status: "handled",
            exitCode,
            stdout: stdout.replace(
              "ok: catalog and assets valid\n",
              `${warnings}ok: catalog and assets valid\n`,
            ),
            stderr,
          },
          spec.name,
        );
      } else if (port.status === "handled") {
        assert.deepEqual(port, { status: "handled", exitCode, stdout, stderr }, spec.name);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `preferences` holding one dotted key, in the block style the reader admits. */
function preference(key: string, value: string): string {
  const parts = key.split(".");
  const last = parts.pop() ?? "";
  const open = parts.map((part, depth) => `${"  ".repeat(depth + 1)}${part}:\n`).join("");
  return `preferences:\n${open}${"  ".repeat(parts.length + 1)}${last}: ${value}\n`;
}

const POSITIVE = [
  ["1", "2147483647"],
  ["0", "-1", "2147483648", "true", "1.5", "x"],
] as const;
const NATURAL = [
  ["0", "2147483647"],
  ["-1", "2147483648", "false", "0.5", "x"],
] as const;
const BOOLEAN = [
  ["true", "false"],
  ["0", "1", "x"],
] as const;
const RATIO = [
  ["0", "1", "0.25"],
  ["-0.5", "1.5", "true", "x"],
] as const;
const oneOf = (...good: string[]) => [good, ["x", "1", "true"]] as const;
const range = (low: number, high: number) =>
  [
    [`${low}`, `${high}`],
    [`${low - 1}`, `${high + 1}`, "true", "x"],
  ] as const;

type Values = readonly [readonly string[], readonly string[]];
const each = (keys: string, values: Values): [string, Values][] =>
  keys.split(" ").map((key) => [key, values]);

const RULES: [string, Values][] = [
  ...each("runtime.native daemon.http_port", [[], ["x"]]),
  ...each("runtime.engine_install", oneOf("auto", "ask", "off")),
  ...each("daemon.event_capacity", range(1, 65_536)),
  ...each("daemon.http_port", range(0, 65_535)),
  ...each("daemon.idle_exit_seconds", range(1, 2_147_483)),
  ...each("daemon.group_commit_ms", range(0, 25)),
  ...each("daemon.mode", oneOf("off", "auto", "on")),
  ...each("daemon.durability", oneOf("off", "on")),
  ...each("fleet.supervisor", oneOf("off", "on")),
  ...each("fleet.exception_digest_top_k", range(1, 50)),
  ...each("fleet.exception_digest_max_tokens", range(500, 4000)),
  ...each(
    "tick.interval_minutes tick.stall_minutes tick.max_quiet_ticks tick.pr_hold_hours " +
      "tick.signal_timeout_seconds select.early_handback_window_hours board.stale_hours " +
      "board.owner_question_reminder_hours board.forge_batch_size board.forge_timeout_seconds " +
      "board.issue_growth_days board.thread_id_max_chars ledger.usage_source_bytes " +
      "ledger.usage_max_rows ledger.retention_days ledger.optimistic_attempts " +
      "ledger.daily_min_baseline_rows ledger.index_timeout_ms ledger.index_rebuild_attempts " +
      "history.continuation_hours history.quality_window_minutes history.quality_min_turns " +
      "refusal.max_families selection.receipt_ttl_hours select.measured_cost.min_items " +
      "select.measured_cost.window_days backlog.auto_signal_threshold",
    POSITIVE,
  ),
  ...each(
    "tick.jitter_seconds select.early_handback_limit followups.expire_after_days " +
      "board.close_after_days board.forge_cache_ttl_seconds ledger.rotate_bytes " +
      "ledger.usage_rotate_bytes ledger.usage_live_seconds ledger.quota_sample_min_minutes " +
      "relative_reset_lag_minutes refusal.retries worktrees.min_idle_hours " +
      "worktrees.advise_over",
    NATURAL,
  ),
  ...each("tick.outbox_max_bytes", range(4096, 2_147_483_647)),
  ...each("tick.timer_minutes", range(2, 60)),
  ...each("tick.sources", [
    ["llm", "local", "auto", "[llm]", "[local, llm]"],
    ["x", "[]", "[auto]", "1"],
  ]),
  ...each(
    "handback.auto_classify select.count_design_blocks select.measured_cost.enabled " +
      "board.reconcile ledger.usage_enabled ledger.retention_enabled ledger.index " +
      "history.quality_events report_acks refusal.reword_first usage.flag_unapproved_fast",
    BOOLEAN,
  ),
  ...each("handback.summary_bytes", range(256, 65_536)),
  ...each(
    "ledger.daily_min_ratio ledger.session_export_skip_ratio ledger.context_unknown_window_ratio",
    RATIO,
  ),
  ...each("supervision.report_progress", oneOf("on-state-change", "always")),
  ...each("release.notify", oneOf("active-only", "all", "none")),
  ...each("supervision.snapshot_command supervision.delivery_command", [
    [
      "null",
      "[a]",
      "[a, --json]",
      '["two words"]',
      "[a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a]",
    ],
    [
      "a",
      '"a b"',
      "[]",
      "[1]",
      '[""]',
      "[a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a, a]",
      "{a: b}",
      "false",
      '["a\tb"]',
      '["a\u200bb"]',
    ],
  ]),
  ...each("new_conversations", oneOf("ask", "allow")),
  ...each("design_checkpoints", oneOf("ask", "delegate")),
  ...each("rebalance", oneOf("auto", "suggest", "off")),
  ...each("worker_self_review", oneOf("none", "cheap", "full")),
  ...each("prod_changes", oneOf("delegate", "direct-on-incident", "ask")),
  ...each("prod_window_override", oneOf("ask", "allow")),
  ...each("worktrees.retire", oneOf("advise", "auto", "off")),
  ...each("board.language", [
    ["es", "es-CO", "zh-Hant-TW"],
    ["e", "es_CO", "es-", "1"],
  ]),
  ...each("board.state_prefixes", [
    ["{done: [done, shipped]}", "{pending: [later]}"],
    ["{nope: [a]}", "{done: []}", "{done: [open]}", "[a]"],
  ]),
];

await test("the supervision command keys leave check's answer unchanged", () => {
  const body = "preferences:\n  supervision:\n    report_progress: always\n";
  differential([
    { name: "without the keys", body, accepted: true },
    {
      name: "with the keys",
      body: `${body}    snapshot_command: [snap, --json]\n    delivery_command: [send]\n`,
      accepted: true,
    },
  ]);
});

await test("worktree advisory path produces identical check output in both engines", () => {
  differential(
    ["false", "/tmp/worktree-advisory.json", "42"].map((value) => ({
      name: value,
      body: preference("worktree_advisory_path", value),
      accepted: true,
    })),
  );
});

await test("every own preference is Python's at its bounds", () => {
  differential(
    RULES.flatMap(([key, [good, bad]]) => [
      ...good.map((value) => ({
        name: `${key}: ${value}`,
        body: preference(key, value),
        accepted: true,
        ...(retiredRules.has(key) ? { retired: [key] } : {}),
      })),
      ...bad.map((value) => ({
        name: `refused ${key}: ${value}`,
        body: preference(key, value),
        accepted: false,
      })),
    ]),
  );
});

await test("all nine validated legacy settings add a retirement warning to Python's report", () => {
  const evidence =
    "  evidence_store:\n    enabled: false\n    command: swarmready evidence\n" +
    "    producer: agent-orchestration\n    repo: null\n    timeout_seconds: 2\n";
  differential([
    {
      name: "all nine keys, alongside Python's existing warning",
      body:
        "preferences:\n" +
        evidence +
        "  ledger: {layout: single, usage_rotate_bytes: 0, retention_enabled: false, retention_days: 90, session_export_skip_ratio: 0.2}\n" +
        "  review: {repo_transfers: {}}\n  rebalance: off\n  release: {notify: none}\n" +
        "  models: {avoid: [no-such-model]}\n",
      accepted: true,
      retired: [
        "evidence_store",
        "ledger.layout",
        "ledger.usage_rotate_bytes",
        "ledger.retention_enabled",
        "ledger.retention_days",
        "ledger.session_export_skip_ratio",
        "review.repo_transfers",
        "rebalance",
        "release.notify",
      ],
    },
    {
      name: "the usage rotation value an older example shipped",
      body: preference("ledger.usage_rotate_bytes", "33554432"),
      accepted: true,
      retired: ["ledger.usage_rotate_bytes"],
    },
    {
      name: "explicitly disabled evidence store with other settings defaulted",
      body: preference("evidence_store", "{enabled: false}"),
      accepted: true,
      retired: ["evidence_store"],
    },
    ...[
      ["evidence_store", "{unexpected: true}"],
      ["ledger.layout", "split"],
      ["review.repo_transfers", "{github.com/team/old: github.com/team/new}"],
    ].map(([key = "", value = ""]) => ({
      name: `defer ${key}`,
      body: preference(key, value) + "  rebalance: suggest\n",
      accepted: false,
    })),
  ]);
});

await test("every evidence_store field is Python's at its bounds", () => {
  const fields = [
    ["enabled", ["true", "false", "auto"], ["yes", "'true'"]],
    ["command", ["swarmready evidence"], ["other put"]],
    ["producer", ["a-b1"], ["Bad", "a-", '"a\\n"']],
    ["repo", ["null"], ["owner/repo"]],
    ["timeout_seconds", ["0.001", "60"], ["0", "60.5", "true", ".nan"]],
  ] as const;
  differential(
    fields.flatMap(([field, good, bad]) => [
      ...good.map((value) => ({
        name: `${field}: ${value}`,
        body: preference(`evidence_store.${field}`, value),
        accepted: true,
        retired: ["evidence_store"],
      })),
      ...bad.map((value) => ({
        name: `refused ${field}: ${value}`,
        body: preference(`evidence_store.${field}`, value),
        accepted: false,
      })),
    ]),
  );
});

await test("copies of the example do not warn about retired keys", () => {
  const body = readFileSync(join(scripts, "../assets/assets.example.yaml"), "utf8");
  const edited = body
    .split("\n")
    .filter((line) => !line.startsWith("updated:"))
    .join("\n");
  differential([
    { name: "fresh copy", body, accepted: true },
    { name: "edited copy", body: edited, accepted: true },
  ]);
});

await test("a key outside the table is not read as a dotted path", () => {
  differential(
    ["tick.timer_minutes: 5", '"report_acks.x": true', "tick: 5", "tick: null", "nope: {}"].map(
      (line) => ({ name: line, body: `preferences:\n  ${line}\n`, accepted: false }),
    ),
  );
});

const PINS = [undefined, "python", "hybrid", "ts"];
const OVERRIDES = [undefined, "", "python", "hybrid", "ts", "x"];
const NATIVES = [undefined, "", "0", "1", "x"];

function runtime(pin: string | undefined, native: string | undefined): string {
  const lines = [
    ...(pin === undefined ? [] : [`    engine: ${pin}`]),
    ...(native === undefined ? [] : [`    native: ${native}`]),
  ];
  return lines.length === 0 ? "" : `preferences:\n  runtime:\n${lines.join("\n")}\n`;
}

/** Python prints a repair or a conflict line for these; the port defers them. */
function refused(pin?: string, override?: string, native?: string, flag?: string): boolean {
  if (override === "x" || flag === "x") return true;
  if (pin !== undefined && override !== undefined && override !== "" && pin !== override)
    return true;
  return native !== undefined && Boolean(flag) && (native === "true") !== (flag === "1");
}

await test("every engine pin and override answers as Python or defers", () => {
  const cases = PINS.flatMap((pin) =>
    OVERRIDES.flatMap((override) =>
      NATIVES.flatMap((flag) =>
        [undefined, "true", "false"].map((native) => ({
          name: `pin ${pin} native ${native} AO_ENGINE ${override} AO_NATIVE ${flag}`,
          body: runtime(pin, native),
          env: {
            ...(override === undefined ? {} : { AO_ENGINE: override }),
            ...(flag === undefined ? {} : { AO_NATIVE: flag }),
          },
          accepted: !refused(pin, override, native, flag),
        })),
      ),
    ),
  );
  differential(cases);
});

await test("the runtime the port requires is the one Python looks for", () => {
  const source = readFileSync(join(scripts, "orch_check.py"), "utf8");
  const block = source.slice(source.indexOf("ENGINE_CLI_SOURCES = ("));
  const names = block
    .slice(0, block.indexOf(")"))
    .split('"')
    .filter((_, at) => at % 2 === 1);
  const port = readFileSync(join(root, "engine/src/commands/ops/check-runtime.ts"), "utf8");
  for (const name of names) assert.ok(port.includes(name), name);
});

type Checkout = { name?: string; version?: string; pin?: string; missing?: string; shim?: boolean };

/** A development checkout as `source_available` sees it, one fault at a time. */
function checkout(dir: string, fault: Checkout): string {
  const { name = "node", version = "26.15.0", pin = version } = fault;
  const sources = readFileSync(join(scripts, "orch_check.py"), "utf8");
  const listed = sources.slice(sources.indexOf("ENGINE_CLI_SOURCES = ("));
  const files = listed
    .slice(0, listed.indexOf(")"))
    .split('"')
    .filter((_, at) => at % 2 === 1);
  const write = (path: string, body: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  };
  for (const file of files) if (file !== fault.missing) write(`engine/src/${file}`, "");
  write(".nvmrc", `${pin}\n`);
  write("engine/node_modules/node/package.json", JSON.stringify({ name, version }));
  write("engine/node_modules/node/bin/node", "");
  chmodSync(join(dir, "engine/node_modules/node/bin/node"), 0o755);
  mkdirSync(join(dir, "engine/node_modules/.bin"));
  const shim = join(dir, "engine/node_modules/.bin/node");
  if (fault.shim === true) write("engine/node_modules/.bin/node", "");
  else symlinkSync("../node/bin/node", shim);
  chmodSync(shim, 0o755);
  return join(dir, "engine");
}

const FAULTS: [string, Checkout][] = [
  ["another package", { name: "bun" }],
  ["another version than pinned", { pin: "26.16.0" }],
  ["an old major", { version: "24.1.0" }],
  ["a partial version", { version: "26" }],
  ["a missing source", { missing: "reviews.ts" }],
  ["missing RPC wire helpers", { missing: "rpc-wire.ts" }],
  ["a shim that is not the runtime", { shim: true }],
];

await test("an engine pin needs the checkout Python would accept", () => {
  for (const [name, fault] of [["a whole checkout", {}], ...FAULTS] as const) {
    const dir = mkdtempSync(join(tmpdir(), "check-source-"));
    try {
      const engine = checkout(dir, fault);
      const whole = name === "a whole checkout";
      const pinned = new Map([["runtime", new Map([["engine", "hybrid"]])]]);
      if (whole) assert.deepEqual(runtimeNotes(pinned, {}, engine), [], name);
      else assert.throws(() => runtimeNotes(pinned, {}, engine), name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
