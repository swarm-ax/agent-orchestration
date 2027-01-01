import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runLiveProbeCommand, type LiveProbeOptions } from "./entry-probe-live.ts";
import { prepareAntigravity } from "./probe-sampler-antigravity.ts";
import { probeClaude } from "./probe-sampler-claude.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const OTHER = "  - id: spare\n    status: ok  # spare status\n";
const ROW = `  - id: work
    aliases: {t3: [selected]}
    status: ok
    probe: {kind: antigravity}
`;
const SCOPE = "harnesses:\n  t3: {providers: {work: {service_tier: default}, spare: {}}}\n";
const BASE = `version: 1\nupdated: first  # first date\nproviders:\n${ROW}${OTHER}${SCOPE}`;
const READOUT = {
  groups: [
    {
      name: "default",
      models: ["fixture"],
      buckets: [
        { remaining_fraction: 0.625, window: "weekly", reset_time: "2027-01-01T00:00:00Z" },
      ],
    },
  ],
};
const REPORT =
  "work: ok (1/1 groups usable)\n" +
  "  group default: ok (37.5% of 7d, resets 2027-01-01T00:00:00+00:00) [fixture]\n" +
  "  note: unmatched model names kept as-is: fixture\n" +
  "action: probed 1 provider(s) (1 ok); run select to apply them\n";
const AGY = `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$HOME/sampler.calls"
"$HOME/assets-writer"
cat "$HOME/readout.json"
`;
const REPLACE_ASSETS = `#!/bin/sh
set -eu
cp "$HOME/competing.yaml" "$HOME/writer.yaml"
mv "$HOME/writer.yaml" "$HOME/assets.yaml"
`;
const ORCH_WRITER = `#!/bin/sh
set -eu
set -- "$PROBE_WRITER_COMMAND" "$PROBE_WRITER_PROVIDER" "$PROBE_WRITER_VALUE" --assets "$HOME/assets.yaml" --now "$PROBE_WRITER_NOW"
if [ "$PROBE_WRITER_COMMAND" = exhaust ]; then
  set -- "$@" --ledger "$HOME/writer-ledger.jsonl" --run-id probe-race-writer
fi
python3 -I -B "$PROBE_WRITER_ORCH" "$@" > "$HOME/writer.stdout"
`;

// During sampling             Native answer       Exit   Kept bytes
// Unrelated row or other view  Python probe result  0     Writer + sample
// Only updated or encoding    Python probe result  0     Latest comment/BOM + sample
// Failed probe, good sibling  Python probe result  0     Writer + successful sample
// Only probe fails            Python probe result  0     Writer, no history
// Sampled row status           Native retry         1     Writer, no history
// Sampled row removed/renamed  Native retry         1     Writer, no history
// Alias or active view change  Native retry         1     Writer, no history
// Unsupported document         Native retry         1     Writer, no history
// Existing snapshot            Python probe result  0     Sample
// Never run a second sampler or overwrite the writer on a native retry.
const cases = [
  ["unchanged snapshot", BASE, "merge"],
  ["unrelated status", BASE.replace(OTHER, OTHER.replace("ok", "low")), "merge"],
  [
    "unrelated exhausted row",
    BASE.replace(OTHER, OTHER.replace("ok", "exhausted") + "    exhausted_until: 2026-12-24\n"),
    "merge",
  ],
  ["updated only", BASE.replace("first  # first date", "second  # writer date"), "merge"],
  ["writer's BOM and CRLF", "\ufeff" + BASE.replaceAll("\n", "\r\n"), "merge"],
  ["another harness", BASE + "  other: {providers: {spare: {service_tier: fast}}}\n", "merge"],
  [
    "threshold and history interval",
    BASE + "preferences: {low_threshold: 20, ledger: {quota_sample_min_minutes: 20}}\n",
    "merge",
  ],
  ["sampled status", BASE.replace(ROW, ROW.replace("status: ok", "status: low")), "retry"],
  ["sampled row removed", BASE.replace(ROW, ""), "retry"],
  ["sampled row renamed", BASE.replace(ROW, ROW.replace("id: work", "id: renamed")), "retry"],
  [
    "alias transferred",
    BASE.replace("t3: [selected]", "t3: [previous]").replace(
      OTHER,
      OTHER + "    aliases: {t3: [selected]}\n",
    ),
    "retry",
  ],
  ["active harness overlay", BASE.replace("service_tier: default", "service_tier: fast"), "retry"],
  ["unsupported document", BASE.replace(OTHER, OTHER + "    reserve: 1.0\n"), "retry"],
  [
    "groups invalidated",
    BASE.replace(OTHER, OTHER + "    groups: [{name: g, models: [false]}]\n"),
    "retry",
  ],
] as const;

function fixture(
  t: TestContext,
  competing: string,
  initial = BASE,
  selected: string | null = "selected",
) {
  const cwd = mkdtempSync(join(tmpdir(), "ao-probe-save-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "agy"), AGY, { mode: 0o700 });
  writeFileSync(join(cwd, "assets-writer"), REPLACE_ASSETS, { mode: 0o700 });
  writeFileSync(join(cwd, "competing.yaml"), competing);
  writeFileSync(join(cwd, "readout.json"), JSON.stringify(READOUT));
  const file = join(cwd, "assets.yaml");
  writeFileSync(file, initial, { mode: 0o600 });
  const ledger = join(cwd, "ledger.jsonl");
  const args = [
    "--assets",
    file,
    "--ledger",
    ledger,
    "--now",
    NOW,
    ...(selected === null ? [] : ["--provider", selected]),
    "--full",
  ];
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    PATH: `${cwd}:/usr/bin:/bin`,
    AGENT_ORCHESTRATION_HARNESS: "t3",
    AO_NATIVE: "0",
    AO_ENGINE: "python",
    AO_HOST_ID: "fixture",
    AO_LEDGER_CACHE: "0",
    TZ: "UTC",
  };
  return { cwd, file, ledger, args, env };
}

type Fixture = ReturnType<typeof fixture>;

function orchWriter(f: Fixture, command: "exhaust" | "status", provider: string, value: string) {
  writeFileSync(join(f.cwd, "assets-writer"), ORCH_WRITER, { mode: 0o700 });
  Object.assign(f.env, {
    PROBE_WRITER_ORCH: ORCH,
    PROBE_WRITER_NOW: NOW,
    PROBE_WRITER_COMMAND: command,
    PROBE_WRITER_PROVIDER: provider,
    PROBE_WRITER_VALUE: value,
  });
}

function python(f: Fixture) {
  const out = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...f.args], {
    cwd: f.cwd,
    env: f.env,
    encoding: "utf8",
  });
  assert.ifError(out.error);
  return { status: "handled", exitCode: out.status, stdout: out.stdout, stderr: out.stderr };
}

function native(f: Fixture, hooks?: LiveProbeOptions["hooks"]) {
  return runLiveProbeCommand(f.args, {
    env: f.env,
    samplers: {
      antigravity: (cfg, now) =>
        prepareAntigravity(cfg, { cwd: f.cwd, env: f.env, catalog: undefined }).sample(now),
      claude: (cfg, now, ctx) =>
        probeClaude(cfg, now, ctx, {
          env: f.env,
          request: () => assert.fail("the Claude fixture has no credentials"),
        }),
    },
    ...(hooks === undefined ? {} : { hooks }),
  });
}

function assertSampledOnce(f: Fixture) {
  assert.equal(
    readFileSync(join(f.cwd, "sampler.calls"), "utf8"),
    "-p /usage --output-format json\n",
  );
}

function assertRetry(f: Fixture, got: ReturnType<typeof native>, competing: string) {
  assert.deepEqual(got, {
    status: "handled",
    exitCode: 1,
    stdout: `action: assets changed during write; rerun orch.py probe ${f.args.join(" ")}\n`,
    stderr: "",
  });
  assert.deepEqual(readFileSync(f.file), Buffer.from(competing));
  assert.ok(
    !readdirSync(f.cwd).some((name) => name.startsWith("ledger") || name.startsWith(".orch-")),
  );
}

function history(f: Fixture) {
  const bytes = readFileSync(f.ledger, "utf8");
  const key = pythonRegex('"idempotency_key":"[0-9a-f]{32}"');
  assert.match(bytes, key);
  return bytes.replace(key, '"idempotency_key":"normalized"');
}

for (const scoped of [false, true]) {
  void test(`follow-up observation merges the writer's stamps and new rows (scoped=${scoped})`, (t) => {
    const base = scoped ? BASE : BASE.replace(SCOPE, "");
    const first =
      "followups: # keep heading\n  - kind: review # keep previous row\n    ref: work\n    needs: any\n";
    const writerStamp = "2026-12-25T11:05:00+00:00";
    const competing =
      base +
      first +
      `    seen_at: ${writerStamp} # writer stamp\n` +
      "  - {kind: review, ref: added, needs: any} # writer row\n";
    const py = fixture(t, competing, base + first);
    const ts = fixture(t, competing, base + first);
    let saves = 0;
    assert.deepEqual(native(ts, { afterRename: () => saves++ }), python(py));
    assertSampledOnce(ts);
    assertSampledOnce(py);
    const saved = readFileSync(ts.file, "utf8");
    assert.equal(saved, readFileSync(py.file, "utf8"));
    assert.equal(history(ts), history(py));
    assert.equal(saves, 1);
    assert.ok(saved.includes(`seen_at: ${writerStamp} # writer stamp`));
    assert.equal(saved.split(`seen_at: ${NOW}`).length - 1, 1);
    assert.ok(saved.includes("# writer row"));
  });
}

void test("observation refuses a legacy list installed by the concurrent writer", (t) => {
  const initial = BASE + "followups:\n  - {kind: review, ref: work, needs: any}\n";
  const competing = BASE + "followups: [{kind: review,\n  ref: work, needs: any}]\n";
  const f = fixture(t, competing, initial);
  assertRetry(f, native(f), competing);
  assertSampledOnce(f);
});

for (const [label, competing, action] of cases) {
  void test(`live probe save: ${label}`, (t) => {
    const py = fixture(t, competing);
    const ts = fixture(t, competing);
    const expected = python(py);
    const got = native(ts);
    assertSampledOnce(py);
    assertSampledOnce(ts);
    assert.deepEqual(expected, { status: "handled", exitCode: 0, stdout: REPORT, stderr: "" });
    if (action === "merge") {
      assert.deepEqual(got, expected);
      assert.deepEqual(readFileSync(ts.file), readFileSync(py.file));
      assert.equal(history(ts), history(py));
    } else {
      assertRetry(ts, got, competing);
      assert.notDeepEqual(readFileSync(py.file), Buffer.from(competing));
    }
  });
}

void test("live probe save retains an unrelated writer edit with an explicit offers file", (t) => {
  const competing = BASE.replace(OTHER, OTHER.replace("ok", "low"));
  const py = fixture(t, competing, BASE, null);
  const ts = fixture(t, competing, BASE, null);
  for (const f of [py, ts]) {
    const offers = join(f.cwd, "offers");
    writeFileSync(offers, "selected:fixture # use the scoped alias\n");
    f.args.push("--available", "@" + offers);
  }
  const expected = python(py);
  assert.equal(expected.exitCode, 0, expected.stdout + expected.stderr);
  assert.deepEqual(native(ts), expected);
  assertSampledOnce(py);
  assertSampledOnce(ts);
  assert.deepEqual(readFileSync(ts.file), readFileSync(py.file));
  assert.equal(history(ts), history(py));
});

void test("live probe save: a changed failed probe leaves the successful sample intact", (t) => {
  const claude =
    '  - id: claude\n    status: ok\n    probe: {kind: claude, config_dir: "~/.claude-fixture"}\n';
  const initial = BASE.replace(OTHER, claude).replace("spare: {}", "claude: {}");
  const py = fixture(t, initial, initial, null);
  const ts = fixture(t, initial, initial, null);
  for (const f of [py, ts])
    orchWriter(f, "exhaust", "claude", "You've hit your weekly limit · resets Jan 2, 3am");
  const expected = python(py);
  assertSampledOnce(py);
  assert.equal(expected.exitCode, 0, expected.stdout + expected.stderr);
  assert.ok(expected.stdout.includes("probed 2 provider(s) (1 ok, 1 unverified)"));
  assert.ok(readFileSync(py.file, "utf8").includes("id: claude\n    status: exhausted\n"));
  assert.deepEqual(native(ts), { ...expected, stdout: expected.stdout.replaceAll(py.cwd, ts.cwd) });
  assertSampledOnce(ts);
  assert.deepEqual(readFileSync(ts.file), readFileSync(py.file));
  assert.equal(history(ts), history(py));
});

void test("live probe save: a changed row merges when the only probe fails", (t) => {
  const initial = BASE.replaceAll("id: work", "id: antigravity").replace(
    "work: {",
    "antigravity: {",
  );
  const py = fixture(t, initial, initial, "antigravity");
  const ts = fixture(t, initial, initial, "antigravity");
  for (const f of [py, ts]) {
    orchWriter(f, "status", "antigravity", "low");
    writeFileSync(join(f.cwd, "readout.json"), "not JSON\n");
  }
  const expected = python(py);
  assertSampledOnce(py);
  assert.deepEqual(expected, {
    status: "handled",
    exitCode: 0,
    stdout:
      "antigravity: unverified (agy output is not JSON)\n" +
      "action: probed 1 provider(s) (1 unverified); run select to apply them\n",
    stderr: "",
  });
  assert.ok(readFileSync(py.file, "utf8").includes("id: antigravity\n    status: low\n"));
  assert.deepEqual(native(ts), expected);
  assertSampledOnce(ts);
  assert.deepEqual(readFileSync(ts.file), readFileSync(py.file));
  assert.ok(!readdirSync(ts.cwd).some((name) => name.startsWith("ledger")));
});

void test("live probe save: an alias claims a sampled fallback ID", (t) => {
  const initial = `providers:\n${OTHER}`;
  const competing = initial + "    aliases: {t3: [antigravity]}\n";
  const py = fixture(t, competing, initial, "antigravity");
  const ts = fixture(t, competing, initial, "antigravity");
  const expected = python(py);
  assertSampledOnce(py);
  assert.deepEqual(expected, {
    status: "handled",
    exitCode: 0,
    stdout: REPORT.replace("work:", "antigravity:"),
    stderr: "",
  });
  assert.ok(readFileSync(py.file, "utf8").includes("id: spare\n    status: ok\n"));
  assertRetry(ts, native(ts), competing);
  assertSampledOnce(ts);
});

void test("live probe save: report approval cleanup when a writer supersedes expiry cleanup", (t) => {
  const reset = "2026-12-24T00:00:00+00:00";
  const initial = BASE.replace(
    OTHER,
    OTHER.replace("ok", "exhausted") + `    exhausted_until: ${reset}\n`,
  );
  const changed =
    BASE.replace(OTHER, OTHER.replace("ok", "low")) +
    `preferences:\n  approved_fast: [{target: spare, until: "${reset}"}]\n`;
  const py = fixture(t, changed, initial);
  const ts = fixture(t, changed, initial);
  const expected = python(py);
  assert.deepEqual(expected, {
    status: "handled",
    exitCode: 0,
    stdout:
      "spare: expired lockout cleared -> ok\n" +
      REPORT.replace(
        "action: ",
        `expired approval: approved_fast spare (until ${reset})\naction: `,
      ),
    stderr: "",
  });
  assert.deepEqual(native(ts), {
    ...expected,
    stdout: expected.stdout.replace("spare: expired lockout cleared -> ok\n", ""),
  });
  assertSampledOnce(ts);
  assert.deepEqual(readFileSync(ts.file), readFileSync(py.file));
  assert.equal(history(ts), history(py));
});

void test("live probe save: only report expiry cleanup applied to the writer's document", (t) => {
  const expired = "    exhausted_until: 2026-12-24T00:00:00+00:00\n";
  const initial = BASE.replace(OTHER, OTHER.replace("ok", "exhausted") + expired);
  const py = fixture(t, initial, initial);
  const ts = fixture(t, initial, initial);
  for (const f of [py, ts]) orchWriter(f, "status", "spare", "low");
  const expected = python(py);
  assert.deepEqual(expected, {
    status: "handled",
    exitCode: 0,
    stdout: "spare: expired lockout cleared -> ok\n" + REPORT,
    stderr: "",
  });
  assert.deepEqual(native(ts), { ...expected, stdout: REPORT });
  assertSampledOnce(ts);
  const bytes = readFileSync(ts.file, "utf8");
  assert.ok(bytes.includes("id: spare\n    status: low\n" + expired));
  assert.equal(bytes.replace(expired, ""), readFileSync(py.file, "utf8"));
  assert.equal(history(ts), history(py));
});

void test("live probe save: a flag threshold stays active after a preferences write", (t) => {
  const changed = BASE + "preferences: {low_threshold: 95}\n";
  const py = fixture(t, changed);
  const ts = fixture(t, changed);
  for (const f of [py, ts]) f.args.push("--low-threshold", "20");
  const expected = python(py);
  assert.equal(expected.exitCode, 3, expected.stdout + expected.stderr);
  assert.match(expected.stdout, pythonRegex("probed 1 provider\\(s\\) \\(1 low\\)"));
  assert.deepEqual(native(ts), expected);
  assertSampledOnce(ts);
  assert.deepEqual(readFileSync(ts.file), readFileSync(py.file));
  assert.equal(history(ts), history(py));
});

void test("live probe save: reapply the sample when staging sees a newer replacement", (t) => {
  const first = BASE.replace("first  # first date", "second  # writer date");
  const last = first.replace(OTHER, OTHER.replace("ok", "low"));
  const ts = fixture(t, first);
  const py = fixture(t, last);
  const attempts: number[] = [];
  const got = native(ts, {
    afterStage: ({ attempt }) => {
      attempts.push(attempt);
      if (attempt === 1) writeFileSync(ts.file, last);
    },
  });
  assert.deepEqual(attempts, [1, 2]);
  assertSampledOnce(ts);
  assert.deepEqual(got, python(py));
  assert.deepEqual(readFileSync(ts.file), readFileSync(py.file));
  assert.equal(history(ts), history(py));
});
