// #3768: F5 shared read-only discovery admission + executable zero-write matrix for every
// write-capable `select` code path (Node + optional local native binary parity via AO_TEST_NATIVE_BIN).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, writeDiscoveryCache } from "../host/discovery.ts";
import { pythonRegex } from "../parity/regex.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const cli = join(import.meta.dirname, "../cli.ts");
const nativeBin = process.env.AO_TEST_NATIVE_BIN;
const FULL = "github.com/acme/orchard#7";
const IDS = pythonRegex(String.raw`[0-9a-f]{32}`, "g");
const root = mkdtempSync(join(tmpdir(), "select-short-ref-prefix-"));
after(() => rmSync(root, { recursive: true, force: true }));

type Mode = "python" | "hybrid" | "ts";
type Runner = "node" | "native";
type RunResult = { rc: number | null; out: string; err: string };
let made = 0;

const BASE_ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const PICK = [
  "--implementer",
  "claude:claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
];
const REVIEW = ["select", "--role", "reviewer", ...PICK, "--run-id", "auto"];
const NO_OFFERS = [
  "select",
  "--role",
  "reviewer",
  ...PICK.slice(0, -2),
  "--run-id",
  "auto",
  "--ref",
  "#7",
];

type Fixture = ReturnType<typeof makeFixture>;

function makeFixture(assetsText = BASE_ASSETS) {
  const base = join(root, String(made++));
  const [home, work] = [join(base, "home"), join(base, "work")];
  mkdirSync(home, { recursive: true });
  mkdirSync(work);
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, assetsText);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_HOST_ID: "h",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2027-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2027-01-01T00:00:00Z",
    AO_OFFLINE: "1",
    AO_LEDGER_CACHE: "0",
    AO_NO_DAEMON: "1",
  };
  const git = (...args: string[]) => {
    const done = spawnSync("git", args, { cwd: work, env, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("remote", "add", "origin", "https://github.com/acme/orchard.git");
  const commit = (text: string) => {
    writeFileSync(join(work, "a.txt"), text);
    git("add", ".");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  const from = commit("base");
  git("update-ref", "refs/remotes/origin/main", from);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const head = commit("feature");
  const ledger = join(home, "ledger.jsonl");
  const gates = ledger + ".gates.json";
  const lock = ledger + ".reviews.lock.sqlite";
  const readOpt = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
  const snapshot = (extra: readonly string[] = []) => ({
    ledger: readOpt(ledger),
    gates: readOpt(gates),
    lock: existsSync(lock),
    assets: readOpt(assetsPath),
    extra: extra.map((p) => [
      p,
      readOpt(p),
      existsSync(p + ".gates.json"),
      existsSync(p + ".reviews.lock.sqlite"),
    ]),
  });
  const run = (mode: Mode, args: readonly string[], runner: Runner = "node"): RunResult => {
    const extra: NodeJS.ProcessEnv =
      mode === "python"
        ? { AO_ENGINE: "python", AO_NATIVE: "0", _AO_HANDED_OFF: "1" }
        : mode === "ts"
          ? { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }
          : { AO_ENGINE: "hybrid" };
    const [program, argv] =
      mode === "python"
        ? ["python3", [orch, ...args]]
        : runner === "native" && nativeBin !== undefined
          ? [nativeBin, [...args]]
          : [process.execPath, [cli, ...args]];
    const done = spawnSync(program, argv, {
      cwd: work,
      env: { ...env, ...extra },
      encoding: "utf8",
    });
    return { rc: done.status, out: done.stdout, err: done.stderr };
  };
  return { home, work, base: from, head, assetsPath, ledger, gates, lock, snapshot, run, env };
}

function writeCache(at: Fixture, opts: { now?: Date; harness?: string } = {}): string {
  const cache = join(at.home, "discovery.json");
  const assets = parseYaml(readFileSync(at.assetsPath, "utf8")) as YamlMap;
  writeDiscoveryCache(
    cache,
    buildDiscoveryCache({
      harness: opts.harness ?? "codex",
      source: "cli",
      assets,
      now: opts.now ?? new Date(),
      providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
    }),
  );
  return cache;
}

function runners(): readonly Runner[] {
  return nativeBin !== undefined ? ["node", "native"] : ["node"];
}

function assertParityHold(
  name: string,
  build: () => {
    at: Fixture;
    argv: readonly string[];
    extraLedgers?: readonly string[] | undefined;
  },
  expected: { hybrid: number; ts: number },
  allowNativeKeyedTsDiff = false,
): void {
  for (const mode of ["hybrid", "ts"] as const) {
    let first: RunResult | undefined;
    for (const runner of runners()) {
      const { at, argv, extraLedgers } = build();
      const before = at.snapshot(extraLedgers);
      const res = at.run(mode, argv, runner);
      assert.equal(res.rc, expected[mode], `${name} (${mode}/${runner}): ${res.out}${res.err}`);
      if (expected[mode] === 3) {
        assert.ok(
          res.out.includes("action: hold selection; "),
          `${name} (${mode}/${runner}): ${res.out}`,
        );
        assert.ok(res.out.includes(FULL), `${name} (${mode}/${runner}): ${res.out}`);
      }
      assert.deepEqual(
        at.snapshot(extraLedgers),
        before,
        `${name} (${mode}/${runner}) wrote bytes`,
      );
      const norm = (text: string) =>
        text.replaceAll(at.home, "<HOME>").replaceAll(at.work, "<WORK>");
      const normalized = { rc: res.rc, out: norm(res.out), err: norm(res.err) };
      if (first === undefined) first = normalized;
      else if (!(allowNativeKeyedTsDiff && mode === "ts"))
        assert.deepEqual(normalized, first, `${name} (${mode}) node vs native mismatch`);
    }
  }
}

void test("F5: shared read-only discovery admission holds online no-harness cache reuse with 0 writes", () => {
  const f5Cases: readonly {
    name: string;
    prefix: readonly string[];
    exportMode: "valid" | "missing" | "none";
    staleProfile?: true;
  }[] = [
    {
      name: "F5-1: --harness= + valid AO_HARNESS_DISCOVERY_FILE",
      prefix: ["--harness="],
      exportMode: "valid",
    },
    {
      name: "F5-2: --ha=codex --harness= + valid AO_HARNESS_DISCOVERY_FILE",
      prefix: ["--ha=codex", "--harness="],
      exportMode: "valid",
    },
    {
      name: "F5-3a: --harness= + nonexistent AO_HARNESS_DISCOVERY_FILE",
      prefix: ["--harness="],
      exportMode: "missing",
    },
    {
      name: "F5-3b: --ha=codex --harness= + nonexistent AO_HARNESS_DISCOVERY_FILE",
      prefix: ["--ha=codex", "--harness="],
      exportMode: "missing",
    },
    {
      name: "F5-4: stale cache + discovery_command + AO_OFFLINE=0 + --harness=",
      prefix: ["--harness="],
      exportMode: "none",
      staleProfile: true,
    },
  ];
  for (const c of f5Cases) {
    assertParityHold(
      c.name,
      () => {
        const assetsText = c.staleProfile
          ? `${BASE_ASSETS}harnesses:\n  codex:\n    discovery_command: "false"\n`
          : BASE_ASSETS;
        const at = makeFixture(assetsText);
        const now = c.staleProfile ? new Date(Date.now() - 400_000) : new Date();
        at.env.AO_DISCOVERY_FILE = writeCache(at, { now });
        at.env.AO_OFFLINE = "0";
        if (c.exportMode !== "none") {
          const exp = join(at.home, "harness-export.json");
          if (c.exportMode === "valid")
            writeFileSync(
              exp,
              JSON.stringify({
                providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
              }),
            );
          at.env.AO_HARNESS_DISCOVERY_FILE = exp;
        }
        return { at, argv: [...c.prefix, ...NO_OFFERS] };
      },
      { hybrid: 3, ts: 1 },
    );
  }
});

type WriteCase = {
  name: string;
  setup: (at: Fixture) => { argv: readonly string[]; extraLedgers?: readonly string[] };
  assetsText?: string;
  tsExit?: number;
  allowNativeKeyedTsDiff?: true;
};

function writePathCases(): readonly WriteCase[] {
  const bothExhausted =
    "version: 1\nproviders:\n  - id: claude\n    status: exhausted\n    exhausted_until: 2099-01-01T00:00:00Z\n" +
    "  - id: codex\n    status: exhausted\n    exhausted_until: 2099-01-01T00:00:00Z\n";
  const codexExhausted =
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n" +
    "  - id: codex\n    status: exhausted\n    exhausted_until: 2099-01-01T00:00:00Z\n";
  const capped =
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n    max_concurrent: 1\n";
  const planDoc =
    "# Open plan\n\n## Current state\n\n### Items\n\n" +
    "| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n" +
    "| PR-7 | Review item | pending | #7 | no |\n";
  return [
    {
      name: "W1: reviewer select-receipt (--run-id auto)",
      setup: () => ({ argv: [...REVIEW, "--ref", "#7"] }),
    },
    {
      name: "W2a: reviewer select-floor (explicit --role reviewer, no --run-id)",
      setup: () => ({ argv: ["select", "--role", "reviewer", ...PICK, "--ref", "#7"] }),
    },
    {
      name: "W2b: reviewer select-floor (implicit reviewer via --implementer, no --role/--run-id)",
      setup: () => ({ argv: ["select", ...PICK, "--ref", "#7"] }),
    },
    {
      name: "W3: reviewer --final-review --base --head (final-review slot receipt)",
      setup: (at) => {
        writeFileSync(
          at.ledger,
          JSON.stringify({
            event: "review-cap",
            ts: new Date().toISOString(),
            repo: "orchard",
            ref: FULL,
            ref_identity: { kind: "pr", repository: "github.com/acme/orchard", item: "7" },
            decision: "final-review",
          }) + "\n",
        );
        return {
          argv: [...REVIEW, "--ref", "#7", "--final-review", "--base", at.base, "--head", at.head],
        };
      },
    },
    {
      name: "W4: reviewer --catalog --run-id auto (locked catalog receipt + passGate)",
      setup: () => ({
        argv: [
          ...REVIEW,
          "--ref",
          "#7",
          "--catalog",
          join(import.meta.dirname, "../../../skills/agent-orchestration/catalog.yaml"),
        ],
      }),
    },
    {
      name: "W5: reviewer --override P:M@E --reason with --available (tracked override receipt)",
      setup: () => ({
        argv: [
          "select",
          "--role",
          "reviewer",
          ...PICK,
          "--override",
          "codex:gpt-6-2-sol@high",
          "--reason",
          "x",
          "--ref",
          "#7",
        ],
      }),
    },
    {
      name: "W6: reviewer --base --head (non-final review range receipt)",
      setup: (at) => ({ argv: [...REVIEW, "--ref", "#7", "--base", at.base, "--head", at.head] }),
    },
    {
      name: "W7: reviewer --plan with short-ref item ID PR-7 (plan-tracked receipt + planGate)",
      setup: (at) => {
        const plan = join(at.home, "plan.md");
        writeFileSync(plan, planDoc);
        return { argv: [...REVIEW, "--plan", plan, "--ref", "PR-7"] };
      },
    },
    {
      name: "W8: reviewer quota hold (resume follow-up in assets.yaml + gate hold)",
      assetsText: bothExhausted,
      setup: () => ({ argv: [...REVIEW, "--ref", "#7"] }),
    },
    {
      name: "W9: reviewer instance-cap queue hold (queue_step gate in ledger + .gates.json)",
      assetsText: capped,
      setup: (at) => {
        writeFileSync(
          at.ledger,
          JSON.stringify({
            event: "select",
            ts: new Date().toISOString(),
            repo: "orchard",
            ref: "github.com/acme/orchard#99",
            role: "reviewer",
            provider: "codex",
            provider_instance: "codex",
            model: "gpt-6-2-sol",
            effort: "low",
            run_id: "busy1",
            worker_run: "w1",
          }) + "\n",
        );
        return { argv: [...REVIEW, "--ref", "#7"] };
      },
    },
    {
      name: "W10: reviewer high-risk below-tier degraded fallback (preferred-review followup + receipt)",
      assetsText: codexExhausted,
      setup: () => ({
        argv: [
          "select",
          "--role",
          "reviewer",
          "--implementer",
          "claude:claude-opus-5-5",
          "--complexity",
          "frontier",
          "--risk",
          "high",
          "--below-tier",
          "proceed",
          "--available",
          "claude:claude-haiku-5-5,codex:gpt-6-2-sol",
          "--run-id",
          "auto",
          "--ref",
          "#7",
        ],
      }),
    },
    {
      name: "W11: reviewer with existing pending gate in .gates.json (gate.passed resolution write)",
      setup: (at) => {
        writeFileSync(
          at.gates,
          JSON.stringify({
            "select:orchard/#7": {
              gate: "select",
              ref: "orchard/#7",
              reason: "hold",
              inputs: null,
              grants: {},
              followups: [],
            },
          }) + "\n",
        );
        return { argv: [...REVIEW, "--ref", "#7"] };
      },
    },
    {
      name: "W12a: reviewer custom --ledger + --repo + --repo-dir + --paths",
      setup: (at) => {
        const custom = join(at.home, "custom.jsonl");
        return {
          argv: [
            ...REVIEW,
            "--ledger",
            custom,
            "--repo",
            "orchard",
            "--repo-dir",
            at.work,
            "--paths",
            "a.txt",
            "--ref",
            "#7",
          ],
          extraLedgers: [custom],
        };
      },
    },
    {
      name: "W12b: reviewer --idempotency-key with custom --ledger",
      allowNativeKeyedTsDiff: true,
      setup: (at) => {
        const custom = join(at.home, "custom.jsonl");
        return {
          argv: [...REVIEW, "--ledger", custom, "--idempotency-key", "k-write-12", "--ref", "#7"],
          extraLedgers: [custom],
        };
      },
    },
    {
      name: "W13: reviewer omitted --available with online capture (AO_OFFLINE=0 + valid cache)",
      tsExit: 1,
      setup: (at) => {
        at.env.AO_DISCOVERY_FILE = writeCache(at);
        at.env.AO_OFFLINE = "0";
        at.env.AGENT_ORCHESTRATION_HARNESS = "codex";
        return { argv: [...NO_OFFERS] };
      },
    },
    {
      name: "W14: reviewer abbreviated / negative-dash / repeated flags (--rol, --im=, --ref -1#7)",
      setup: () => ({
        argv: [
          "select",
          "--role",
          "implementer",
          "--rol",
          "reviewer",
          "--im=claude:claude-opus-5-5",
          "--complexity",
          "standard",
          "--risk",
          "low",
          "--available",
          "claude:claude-opus-5-5,codex:gpt-6-2-sol",
          "--run-id",
          "auto",
          "--ref",
          FULL,
          "--ref",
          "-1#7",
        ],
      }),
    },
    {
      name: "W15: reviewer cap-hold lock path (--run-id auto does not touch .reviews.lock.sqlite)",
      setup: (at) => {
        const row = (n: number) =>
          JSON.stringify({
            event: "review-round",
            ts: new Date().toISOString(),
            repo: "orchard",
            ref: "github.com/acme/orchard#88",
            run_id: `r${n}`,
            result: "findings",
          });
        writeFileSync(at.ledger, [1, 2, 3].map(row).join("\n") + "\n");
        return { argv: [...REVIEW, "--ref", "#7"] };
      },
    },
  ];
}

void test("every write-capable reviewer select path writes 0 bytes for #7 (unprefixed and prefixed)", () => {
  const prefixes: readonly (readonly string[])[] = [[], ["--harness", "codex"], ["--"]];
  for (const c of writePathCases()) {
    for (const prefix of prefixes) {
      if (c.tsExit !== undefined && prefix.includes("--")) continue;
      const tsExit = prefix.length > 0 && c.tsExit !== undefined ? c.tsExit : 3;
      assertParityHold(
        `${c.name} [${prefix.join(" ") || "unprefixed"}]`,
        () => {
          const at = makeFixture(c.assetsText ?? BASE_ASSETS);
          const { argv, extraLedgers } = c.setup(at);
          return { at, argv: [...prefix, ...argv], extraLedgers };
        },
        { hybrid: 3, ts: tsExit },
        c.allowNativeKeyedTsDiff === true && prefix.length === 0,
      );
    }
  }
});

void test("non-reviewer write paths (implementer plan/override, orchestrator) keep Python parity", () => {
  const plain = (text: string) => text.replaceAll(IDS, "ID");
  const cases: readonly { name: string; build: (at: Fixture) => readonly string[] }[] = [
    {
      name: "W16a: implementer --plan --run-id auto --ref item-7",
      build: (at) => {
        const plan = join(at.home, "plan.md");
        writeFileSync(
          plan,
          "# Open plan\n\n## Current state\n\n### Items\n\n" +
            "| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n" +
            "| item-7 | Work item | pending | #7 | no |\n",
        );
        return [
          "select",
          "--role",
          "implementer",
          ...PICK.slice(2),
          "--plan",
          plan,
          "--run-id",
          "auto",
          "--ref",
          "item-7",
        ];
      },
    },
    {
      name: "W16b: implementer --override --reason --ref #7",
      build: () => [
        "select",
        "--role",
        "implementer",
        ...PICK.slice(2, -2),
        "--override",
        "codex:gpt-6-2-sol@high",
        "--reason",
        "x",
        "--ref",
        "#7",
      ],
    },
    {
      name: "W16c: orchestrator --coordination 1 --run-id auto --ref #7",
      build: () => [
        "select",
        "--role",
        "orchestrator",
        "--coordination",
        "1",
        "--available",
        "claude:claude-opus-5-5,codex:gpt-6-2-sol",
        "--run-id",
        "auto",
        "--ref",
        "#7",
      ],
    },
  ];
  for (const c of cases) {
    const pyBox = makeFixture();
    const py = pyBox.run("python", c.build(pyBox));
    for (const runner of runners()) {
      const hyBox = makeFixture();
      const hy = hyBox.run("hybrid", c.build(hyBox), runner);
      assert.equal(hy.rc, py.rc, `${c.name} (${runner})`);
      assert.equal(plain(hy.out), plain(py.out), `${c.name} (${runner})`);
      assert.equal(hy.err, py.err, `${c.name} (${runner})`);
    }
  }
});
