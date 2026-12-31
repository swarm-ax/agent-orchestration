import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { CommandResult } from "../shared/result.ts";
import { runProbeCapabilities } from "./probe-capabilities.ts";
import { runLiveProbeCommand } from "./probe-live.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const NOW = "2026-12-25T12:00:00+00:00";
const MANUAL = `version: 1
providers:
  - id: manual
    status: exhausted
    exhausted_until: 2026-12-01T00:00:00+00:00
  - id: claude
    probe: {kind: claude, config_dir: "~/.claude_other"}
    policy: avoid
`;
const GRANTS = `preferences:
  approved_emergency:
    - gpt-6-3-astra
    - {target: "claude-opus-5-5@max", when: {complexity: [frontier]}}
    - {target: gpt-6-3-astra, until: "2027-01-01T00:00:00Z"}
  approved_fast: [manual]
`;
const DATED = `followups:
  - {kind: review, ref: a, needs: any, recorded_at: "2026-12-24T00:00:00+00:00"}
`;

type Files = Readonly<Record<string, string>>;

function sandbox(t: TestContext, files: Files): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-probe-o3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body, { mode: 0o600 });
  }
  return dir;
}

const envFor = (home: string, harness: string | undefined): Record<string, string> => ({
  HOME: home,
  PATH: "/usr/bin:/bin",
  TZ: "UTC",
  LC_ALL: "C",
  AO_LEDGER_CACHE: "0",
  ...(harness === undefined ? {} : { AGENT_ORCHESTRATION_HARNESS: harness }),
});

function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isFile() && !entry.name.includes(".lock"))
      out[path.slice(root.length)] = readFileSync(path, "utf8").replaceAll(root, "<D>");
  }
  return out;
}

// Includes lock files and directories: a deterministic defer must leave no trace at all.
const layout = (root: string): string[] =>
  readdirSync(root, { recursive: true, encoding: "utf8" }).sort();

const argsFor = (dir: string, extra: readonly string[]): string[] => [
  ...extra,
  "--assets",
  join(dir, "assets.yaml"),
  "--now",
  NOW,
];

function native(dir: string, extra: readonly string[], harness: string | undefined): CommandResult {
  const env = envFor(dir, harness);
  const args = argsFor(dir, extra);
  return extra.includes("--capabilities")
    ? runProbeCapabilities(args, { cwd: dir, env, home: dir })
    : runLiveProbeCommand(args, { env, home: dir });
}

function parity(t: TestContext, files: Files, extra: readonly string[] = []): string {
  const py = sandbox(t, files);
  const ts = sandbox(t, files);
  const oracle = spawnSync("python3", [ORCH, "probe", ...argsFor(py, extra)], {
    cwd: py,
    env: envFor(py, "t3"),
    encoding: "utf8",
  });
  const got = native(ts, extra, "t3");
  assert.ok(got.status === "handled");
  assert.equal(got.exitCode, oracle.status);
  assert.equal(got.stdout.replaceAll(ts, "<D>"), oracle.stdout.replaceAll(py, "<D>"));
  assert.equal(got.stderr, oracle.stderr);
  assert.deepEqual(tree(ts), tree(py));
  return got.stdout;
}

function defers(t: TestContext, files: Files, extra: readonly string[] = [], harness = "t3"): void {
  const dir = sandbox(t, files);
  const before = [layout(dir), tree(dir)];
  assert.equal(native(dir, extra, harness || undefined).status, "defer");
  assert.deepEqual([layout(dir), tree(dir)], before);
}

const assets = (...parts: string[]): Files => ({ "assets.yaml": parts.join("") });

void test("live probe keeps inert grants and dated follow-ups native", (t) => {
  const out = parity(t, assets(MANUAL, GRANTS, DATED));
  assert.ok(out.includes("manual: expired lockout cleared"));
});

void test("live probe stamps undated follow-ups in the same write", (t) => {
  const undated = "followups:\n  - {kind: review, ref: b, needs: any}\n";
  parity(t, assets(MANUAL, undated));
  parity(t, assets("version: 1\nproviders:\n  - id: manual\n", undated));
  parity(t, assets(MANUAL, "followups: [{kind: review, ref: c, needs: any}]\n"));
});

void test("a pool's own claude directory answers a targeted probe", (t) => {
  const out = parity(t, assets(MANUAL.replace("    policy: avoid\n", "")), [
    "--provider",
    "claude",
  ]);
  assert.ok(out.includes("no OAuth credentials in"));
  assert.ok(out.includes(".claude_other"));
  parity(t, assets(MANUAL), ["--provider", "manual"]);
});

void test("probe --capabilities ignores inert grants and dated follow-ups", (t) => {
  parity(t, assets("version: 1\nproviders:\n", GRANTS, DATED), ["--capabilities"]);
});

void test("reset-bound and harness grants defer with zero writes", (t) => {
  for (const until of ["next-reset", '"reset:week"']) {
    const grant = `preferences:\n  approved_emergency:\n    - {target: gpt-6-3-astra, until: ${until}}\n`;
    defers(t, assets(MANUAL, grant));
    defers(t, assets("version: 1\nproviders:\n", grant), ["--capabilities"]);
  }
  const scoped = `harnesses:
  t3:
    preferences:
      approved_fast:
        - {target: manual, until: "2026-12-01T00:00:00Z"}
`;
  defers(t, assets(MANUAL, scoped));
});

void test("listed follow-ups and unparseable timestamps still defer", (t) => {
  defers(t, assets(MANUAL, DATED), [], "");
  defers(t, assets(MANUAL, "followups:\n  - {needs: any, after: later}\n"));
});

void test("a fast default in a pool's claude directory matches Python parity", (t) => {
  parity(t, { ...assets(MANUAL), ".claude_other/settings.json": '{"fastMode": true}\n' }, [
    "--provider",
    "manual",
  ]);
});

// P5 route | answered | deferred unchanged | never
// Block + flow fields | scoped projection, BOM/CRLF | ambiguous alias, node | edit another pool
// Flow providers | empty list or inert rows | nonempty provider rewrite | sample before admission
// Groups | ordered repairs for visible pools | unsupported scalar | lock, sample or write on repair
// Follow-up stamps | editable rows | unsupported edits | sample or cache before edit admission
// Lock race | merge unrelated edits or retry on conflict (probe-save-race) | none after sampling | replay a sample
const SCOPED = `version: 1
updated: old  # keep date comment
providers:
  - id: one
    aliases: {t3: selected}
    status: exhausted
    exhausted_until: 2026-12-01T00:00:00+00:00
    note: "literal # value" # untouched
    probe: {kind: future}
  - id: two
    aliases: {other: [selected]}
    groups: [{name: hidden, used_percent: bad}]
    status: exhausted
    exhausted_until: 2026-12-01T00:00:00+00:00
harnesses:
  t3: {providers: {one: {service_tier: default}}} # keep
`;

void test("P5: scope limits validation, expiry, discovery and targeted fallback", (t) => {
  const body = "\ufeff" + SCOPED.replaceAll("\n", "\r\n");
  const output = parity(t, assets(body), ["--provider", "SELECTED"]);
  assert.ok(output.includes("one: expired lockout cleared"));
  parity(t, assets(SCOPED), ["--available", "two:model", "--provider", "two"]);
  parity(t, assets(SCOPED), ["--provider", "codex"]);
});

void test("P5: flow rows without edits retain original bytes", (t) => {
  parity(t, assets("\ufeffversion: 1\r\nproviders: [{id: manual}] # keep\r\n"));
  parity(t, assets("providers: [] # keep\r\n"));
});

void test("P5: report every visible group error before filtering by target", (t) => {
  const output = parity(
    t,
    assets(`providers:
  - id: manual
  - id: other
    groups:
      - {name: true, models: [false]}
      - {name: second, used_percent: bad, models: [1]}
      - {name: third, used_percent: '1_0.5'}
`),
    ["--provider", "manual"],
  );
  assert.equal(output.split("error: ").length, 4);
});

void test("P5: uneditable or ambiguous inputs leave no files", (t) => {
  defers(t, assets(SCOPED.replace("other: [selected]", "t3: [selected]")));
  defers(t, assets(SCOPED.replace("id: one", "id: &pool one")));
  defers(t, assets("providers: [{id: codex}]\n"));
});

void test("P5: preserve anchored flow aliases and integral preference thresholds", (t) => {
  const anchored = SCOPED.replace("aliases: {t3", "aliases: &names {t3");
  parity(t, assets(anchored, "preferences: {low_threshold: 80.0}\n"), ["--provider", "selected"]);
  defers(
    t,
    assets(SCOPED.replace("status: exhausted", "groups: [{name: meter, used_percent: 1.0}]")),
  );
  defers(t, assets(SCOPED.replace("id: two", "id: ONE")));
  defers(t, assets(SCOPED, "providers: []\n"));
  defers(t, { ...assets(SCOPED), ".codex/config.toml": " ".repeat((1 << 20) + 1) });
});

void test("P5: a second writer moves the alias after sampling", (t) => {
  const original = SCOPED.replace("kind: future", "kind: codex");
  const other = original
    .replace("t3: selected", "t3: previous")
    .replace("other: [selected]", "t3: [selected]");
  const dir = sandbox(t, assets(original));
  const file = join(dir, "assets.yaml");
  const args = argsFor(dir, ["--provider", "selected"]);
  let calls = 0;
  const result = runLiveProbeCommand(args, {
    env: envFor(dir, "t3"),
    samplers: {
      codex: () => {
        calls++;
        writeFileSync(file, other);
        return { ok: true, result: { used_percent: 42, window: "5h" } };
      },
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 1,
    stderr: "",
    stdout: `action: assets changed during write; rerun orch.py probe ${args.join(" ")}\n`,
  });
  assert.equal(readFileSync(file, "utf8"), other);
  assert.equal(
    layout(dir).some((name) => name.includes("ledger")),
    false,
  );
});

void test("P5: preflight rejects a bad second target before sampling the first", (t) => {
  for (const tail of [
    "  - {id: other, probe: {kind: codex}}",
    "  - id: other\n    groups: [{name: g, used_percent: invalid}]",
  ]) {
    const dir = sandbox(t, assets("providers:\n  - id: codex\n", tail, "\n"));
    const before = [layout(dir), tree(dir)];
    let calls = 0;
    const result = runLiveProbeCommand(argsFor(dir, []), {
      env: envFor(dir, "t3"),
      samplers: {
        codex: () => {
          calls++;
          return { ok: false, error: "unexpected sample" };
        },
      },
    });
    assert.equal(result.status, tail.includes("groups") ? "handled" : "defer");
    assert.equal(calls, 0);
    assert.deepEqual([layout(dir), tree(dir)], before);
  }
});

for (const [label, extra] of [
  ["a provider overlay", "harnesses:\n  t3: {providers: {claude: {}}}\n"],
  ["an anchored field", "    models: &m [a]\n"],
] as const) {
  void test(`P5: an unsupported follow-up edit with ${label} defers before sampling`, (t) => {
    const dir = sandbox(
      t,
      assets(
        "providers:\n  - id: claude\n",
        extra,
        "followups:\n  - {kind: review, ref: a, needs: any}\n",
      ),
    );
    const before = [layout(dir), tree(dir)];
    let calls = 0;
    const result = runLiveProbeCommand(argsFor(dir, ["--provider", "claude"]), {
      env: envFor(dir, "t3"),
      samplers: {
        claude: (_cfg, _now, { cacheDir }) => {
          calls++;
          mkdirSync(cacheDir);
          writeFileSync(join(cacheDir, "sample.json"), "{}\n");
          return { ok: false, error: "unverified (fixture)" };
        },
      },
    });
    assert.deepEqual(result, { status: "defer", reason: "probe follow-ups need Python" });
    assert.equal(calls, 0);
    assert.deepEqual([layout(dir), tree(dir)], before);
  });
}

for (const heading of ['"providers":', "providers :"]) {
  void test(`P5: ${heading} defers before group validation`, (t) => {
    const files = assets(`${heading}
  - id: manual
    groups: [{name: g, used_percent: bad}]
`);
    const py = sandbox(t, files);
    const oracle = spawnSync("python3", [ORCH, "probe", ...argsFor(py, [])], {
      cwd: py,
      env: envFor(py, "t3"),
      encoding: "utf8",
    });
    assert.ifError(oracle.error);
    assert.equal(oracle.stderr, "");
    assert.equal(oracle.status, 0);
    assert.equal(oracle.stdout, "action: no provider was probed; run select to apply them\n");
    assert.equal(
      readFileSync(join(py, "assets.yaml"), "utf8"),
      files["assets.yaml"] + "providers:\n",
    );
    defers(t, files);
  });

  for (const own of ["[]", "null"]) {
    void test(`P5: ${heading} ${own} defers before sampling a fallback provider`, (t) => {
      const dir = sandbox(t, assets(`version: 1\n${heading} ${own}\n`));
      const before = [layout(dir), tree(dir)];
      let calls = 0;
      const result = runLiveProbeCommand(argsFor(dir, ["--provider", "claude"]), {
        env: envFor(dir, "t3"),
        samplers: {
          claude: (_cfg, _now, { cacheDir }) => {
            calls++;
            mkdirSync(cacheDir);
            writeFileSync(join(cacheDir, "sample.json"), "{}\n");
            return { ok: true, result: { used_percent: 42, window: "5h" } };
          },
        },
      });
      assert.equal(calls, 0);
      assert.deepEqual([layout(dir), tree(dir)], before);
      assert.deepEqual(result, { status: "defer", reason: "providers layout error" });
    });
  }
}
