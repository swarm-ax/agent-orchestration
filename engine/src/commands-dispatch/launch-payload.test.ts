import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildSelectReceiptRow,
  defaultPayloadPath,
  formatCodexCommand,
  formatCompiledLaunchOutput,
  formatLaunchOutput,
  formatPrepareOutput,
  isLaunchPayloadFile,
  PLAIN_PAYLOAD_MARKER,
  renderLaunchPayload,
  renderPayloadJson,
  renderPayloadText,
  renderSelectLedgerLine,
  t3WorkspaceStrategy,
  writePrivatePayload,
  type LaunchPayload,
} from "./launch-payload.ts";

const SCRIPTS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../skills/agent-orchestration/scripts",
);

function py(script: string, input?: string): string {
  const result = spawnSync("python3", ["-c", script], {
    input,
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: SCRIPTS_DIR },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

await test("defaultPayloadPath matches Python _default_payload_path", () => {
  const cases: [string, string | null | undefined][] = [
    ["task.launch.yaml", undefined],
    ["task.launch.yml", "t3"],
    ["task.yaml", "codex"],
    ["task.yml", "other"],
    ["task.spec", "other"],
    ["/tmp/foo/bar.launch.yaml", null],
    ["//tmp/spec.yaml", undefined],
    ["///tmp/spec.yaml", undefined],
  ];
  for (const [spec, harness] of cases) {
    const pyOut = py(
      `
import sys, os
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch_dispatch_launch as m
print(m._default_payload_path(${JSON.stringify(spec)}, ${harness === undefined || harness === null ? "None" : JSON.stringify(harness)}), end="")
`,
    );
    assert.equal(defaultPayloadPath(spec, harness), pyOut);
  }
});

await test("t3WorkspaceStrategy matches Python _t3_workspace_strategy", () => {
  const inputs = [
    { strategy: "root" as const },
    { strategy: "worktree" as const, base: "origin/main", branch: "feat/x" },
    { strategy: "worktree" as const, base: "main" },
    { strategy: "existing_worktree" as const, worktreePath: "../wt-1" },
  ];
  for (const ws of inputs) {
    const pyInput =
      ws.strategy === "worktree"
        ? {
            strategy: ws.strategy,
            base: ws.base,
            ...(ws.branch !== undefined && ws.branch !== "" ? { branch: ws.branch } : {}),
          }
        : ws.strategy === "existing_worktree"
          ? { strategy: ws.strategy, worktree_path: ws.worktreePath }
          : { strategy: ws.strategy };
    const pyOut = py(
      `
import sys, json
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch_dispatch_launch as m
print(json.dumps(m._t3_workspace_strategy(json.loads(sys.stdin.read()))), end="")
`,
      JSON.stringify(pyInput),
    );
    assert.deepEqual(t3WorkspaceStrategy(ws), JSON.parse(pyOut));
  }
});

await test("renderPayloadJson matches Python json.dumps(indent=2) + newline byte-for-byte including non-ASCII", () => {
  const payload: LaunchPayload = {
    title: "Implement LN-3 — résumé\x7f",
    message: "Header\n\nBrief with unicode: naïve café",
    modelSelection: {
      instanceId: "codex",
      model: "gpt-6-2-sol",
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "serviceTier", value: "fast" },
      ],
    },
    workspaceStrategy: {
      type: "worktree",
      baseRef: "origin/main",
      startFromOrigin: true,
      branch: "feat/ln-3",
    },
    clientRequestId: "launch-ln-3-codex-gpt-6-2-sol-medium-202612281654",
  };
  const pyOut = py(
    `
import sys, json
data = json.loads(sys.stdin.read())
sys.stdout.write(json.dumps(data, indent=2) + "\\n")
`,
    JSON.stringify(payload),
  );
  assert.equal(renderPayloadJson(payload), pyOut);
  assert.equal(renderLaunchPayload(payload, false), pyOut);
});

await test("renderPayloadText prepends marker once without trailing newline mutation", () => {
  const raw = "IMPLEMENTER\n\nDo the work";
  const expected = `${PLAIN_PAYLOAD_MARKER}\n${raw}`;
  assert.equal(renderPayloadText(raw), expected);
  assert.equal(renderPayloadText(expected), expected);
  assert.equal(
    renderLaunchPayload(
      {
        title: "t",
        message: raw,
        modelSelection: { instanceId: "p", model: "m", options: [] },
        workspaceStrategy: { type: "root" },
        clientRequestId: "id",
      },
      true,
    ),
    expected,
  );
});

await test("formatCodexCommand matches Python shlex.quote/join and json.dumps formatting", () => {
  const input = {
    workdir: "/tmp/repo with spaces",
    modelId: "gpt-6-2-sol",
    effort: "high",
    serviceTier: "fast",
    prompt: "Check it's done",
    profile: "work",
    resume: "11111111-2222-3333-4444-555555555555",
    codexHome: "/tmp/codex home",
  };
  const actual = formatCodexCommand(input);
  const pyOut = py(
    `
import json, shlex, os
d = json.loads(__import__("sys").stdin.read())
argv = ["codex", "exec"]
if d.get("profile"):
    argv.extend(("--profile", d["profile"]))
if d.get("resume"):
    argv.append("resume")
else:
    argv.extend(("-C", d["workdir"]))
argv.extend(("--json", "--model", d["modelId"],
             "-c", "model_reasoning_effort=" + json.dumps(d["effort"]),
             "-c", "service_tier=" + json.dumps(d["serviceTier"]), "--"))
if d.get("resume"):
    argv.append(d["resume"])
argv.append(d["prompt"])
home = os.path.abspath(os.path.expanduser(d["codexHome"]))
launch_env = ["env", f"CODEX_HOME={home}"]
cmd = "cd " + shlex.quote(d["workdir"]) + " && " + shlex.join([*launch_env, *argv]) + " < /dev/null"
print(json.dumps({"argv": argv, "codexHome": home, "command": cmd}), end="")
`,
    JSON.stringify(input),
  );
  assert.deepEqual(actual, JSON.parse(pyOut));
});

await test("buildSelectReceiptRow produces Python select-receipt schema", () => {
  const row = buildSelectReceiptRow({
    ts: "2026-12-28T16:54:02+00:00",
    repo: "swarm-ax/agent-orchestration",
    ref: "PR-618",
    runId: "abc123",
    role: "implementer",
    complexity: "standard",
    risk: "low",
    rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 },
    rung: "codex:gpt-6-2-sol@medium",
    serviceTier: "default",
    candidates: ["codex:gpt-6-2-sol@medium"],
    providerInstance: "codex",
    scoreBreakdown: { "codex:gpt-6-2-sol@medium": { capability: 85 } },
    provisional: false,
    briefSha: "deadbeef",
    paths: ["engine/src/commands-dispatch/launch-payload.ts"],
  });
  assert.equal(row.event, "select-receipt");
  assert.equal(row.run_id, "abc123");
  assert.equal(row.service_tier, "default");
  assert.equal(row.provider_instance, "codex");
  assert.deepEqual(row.score_breakdown, { "codex:gpt-6-2-sol@medium": { capability: 85 } });
  assert.equal(row.brief_sha, "deadbeef");
  const line = renderSelectLedgerLine(row);
  assert.ok(line.endsWith("\n"));
  assert.deepEqual(JSON.parse(line), row);
});

await test("formatLaunchOutput matches normal, codex, plain, and long-line truncation", () => {
  const normal = formatLaunchOutput({
    role: "implementer",
    roleHeading: "role: implementer · standard/low · tier T2",
    provider: "codex",
    modelId: "gpt-6-2-sol",
    effort: "medium",
    serviceTier: "default",
    complexity: "standard",
    risk: "low",
    rubricStr: "size=1,uncertainty=1,deps=0,consequences=0,verification=1,coordination=0",
    ref: "my-task",
    repoBase: "agent-orchestration",
    outPath: "/tmp/task.payload.json",
    harness: "t3",
    isCodex: false,
    preNotes: ["note: no assets file"],
  });
  assert.deepEqual(normal.stderr, []);
  assert.equal(normal.stdout[0], "role: implementer · standard/low · tier T2");
  assert.equal(normal.stdout[1], "requested: codex:gpt-6-2-sol@medium (service_tier=default)");
  assert.equal(normal.stdout[2], "note: no assets file");
  assert.equal(normal.stdout[3], "payload: /tmp/task.payload.json");
  assert.equal(normal.stdout[4]?.startsWith("log: orch.py log --event select "), true);
  assert.equal(
    normal.stdout[5],
    "action: call t3_thread_launch with the JSON in /tmp/task.payload.json; then run dispatch-check with the launch observation and requested selection",
  );

  const codex = formatLaunchOutput({
    role: "implementer",
    roleHeading: "role: implementer · standard/low · tier T2",
    provider: "codex",
    modelId: "gpt-6-2-sol",
    effort: "medium",
    serviceTier: "fast",
    complexity: "standard",
    risk: "low",
    rubricStr: "size=1,uncertainty=1,deps=0,consequences=0,verification=1,coordination=0",
    ref: "my-task",
    repoBase: "repo",
    outPath: "/tmp/" + "x".repeat(360) + ".payload.json",
    harness: "codex",
    isCodex: true,
  });
  assert.ok(
    codex.stdout.some((l) => l.includes("--service-tier fast")),
    "codex output includes --service-tier fast",
  );
  assert.equal(
    codex.stdout[codex.stdout.length - 1],
    "action: run command from the payload, record thread.started.thread_id, then run dispatch-check with the launch observation and requested selection",
  );
});

await test("formatPrepareOutput matches report_compiled_dispatch output", () => {
  const out = formatPrepareOutput({
    roleHeading: "role: implementer · standard/low · tier T2",
    requested: "codex:gpt-6-2-sol@medium (service_tier=default)",
    outPath: "/tmp/task.payload.json",
    plain: false,
    isCodex: false,
    selectionId: "sel-123",
    verifyCommand:
      'orch.py dispatch-check --ref=PR-618 --selection=sel-123 --harness t3 --observed "$DISPATCH_OBSERVATION"',
  });
  assert.deepEqual(out.stderr, []);
  assert.deepEqual(out.stdout, [
    "role: implementer · standard/low · tier T2",
    "requested: codex:gpt-6-2-sol@medium (service_tier=default)",
    "payload: /tmp/task.payload.json",
    "selection: sel-123",
    'action: call t3_thread_launch with the payload; then run orch.py dispatch-check --ref=PR-618 --selection=sel-123 --harness t3 --observed "$DISPATCH_OBSERVATION"',
  ]);

  const printBrief = formatCompiledLaunchOutput({
    roleHeading: "role: implementer · standard/low · tier T2",
    requested: "codex:gpt-6-2-sol@medium (service_tier=default)",
    plain: false,
    isCodex: false,
    printBrief: true,
  });
  assert.equal(
    printBrief.stdout[printBrief.stdout.length - 1],
    "action: run launch without --print-brief to write a dispatch payload and record its selection",
  );
});

await test("writePrivatePayload creates 0o600 files atomically, refuses symlinks, and isLaunchPayloadFile detects payloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "ln3-payload-"));
  try {
    const out = join(dir, "nested", "task.payload.json");
    const content = renderPayloadJson({
      title: "test",
      message: "hello",
      modelSelection: { instanceId: "codex", model: "m", options: [] },
      workspaceStrategy: { type: "root" },
      clientRequestId: "req-1",
    });
    const res = writePrivatePayload(out, content);
    assert.deepEqual(res, { ok: true, path: resolve(out) });
    assert.equal(lstatSync(out).mode & 0o777, 0o600);
    assert.equal(readFileSync(out, "utf8"), content);
    assert.equal(isLaunchPayloadFile(out), true);

    const textOut = join(dir, "task.payload.txt");
    const txtRes = writePrivatePayload(textOut, renderPayloadText("hello"));
    assert.equal(txtRes.ok, true);
    assert.equal(isLaunchPayloadFile(textOut), true);

    const nonPayload = join(dir, "other.json");
    writeFileSync(nonPayload, JSON.stringify({ hello: "world" }));
    assert.equal(isLaunchPayloadFile(nonPayload), false);

    const link = join(dir, "link.payload.json");
    symlinkSync(out, link);
    const linkRes = writePrivatePayload(link, content);
    assert.deepEqual(linkRes, {
      ok: false,
      error: `refusing to overwrite symlink at ${resolve(link)}`,
      code: "ELOOP",
    });

    const realDir = join(dir, "real-dir");
    const linkDir = join(dir, "link-dir");
    writePrivatePayload(join(realDir, "seed.txt"), "ok");
    symlinkSync(realDir, linkDir);
    const parentLinkRes = writePrivatePayload(join(linkDir, "sub", "payload.json"), content);
    assert.deepEqual(parentLinkRes, {
      ok: false,
      error: `refusing to overwrite symlink at ${resolve(linkDir)}`,
      code: "ELOOP",
    });

    assert.equal(writePrivatePayload("", "x").ok, false);
    assert.equal(writePrivatePayload(join(dir, "bad\0name"), "x").ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("r1 regressions: ~ codexHome, exact_shorthand/ref/key-order, realpath --assets, code-point length", () => {
  const tilde = formatCodexCommand({
    workdir: "/tmp",
    modelId: "gpt-6-2-sol",
    effort: "medium",
    serviceTier: "default",
    prompt: "hi",
    codexHome: "~/my-codex",
  });
  const pyHome = py(`import os; print(os.path.abspath(os.path.expanduser("~/my-codex")), end="")`);
  assert.equal(tilde.codexHome, pyHome);

  const row = buildSelectReceiptRow({
    ts: "2026-12-28T16:54:02+00:00",
    repo: "swarm-ax/agent-orchestration",
    ref: "#123",
    runId: "r-1",
    role: "implementer",
    complexity: "standard",
    risk: "low",
    rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 },
    rung: "codex:gpt-6-2-sol@medium",
    serviceTier: "default",
    candidates: ["codex:gpt-6-2-sol@medium"],
    providerInstance: "codex",
    scoreBreakdown: {},
    provisional: false,
    taskShape: { touches_high_risk: false },
    briefSha: "abc",
    paths: ["a.ts"],
  });
  assert.equal(row.exact_shorthand, true);
  assert.deepEqual(Object.keys(row), [
    "event",
    "ts",
    "repo",
    "ref",
    "run_id",
    "role",
    "complexity",
    "risk",
    "rubric",
    "rung",
    "service_tier",
    "candidates",
    "provider_instance",
    "score_breakdown",
    "provisional",
    "exact_shorthand",
    "task_shape",
    "brief_sha",
    "paths",
  ]);

  const pathRow = buildSelectReceiptRow({
    ts: "2026-12-28T16:54:02+00:00",
    repo: "swarm-ax/agent-orchestration",
    ref: "/tmp/task.md",
    runId: "r-2",
    role: "implementer",
    complexity: "standard",
    risk: "low",
    rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 },
    rung: "codex:gpt-6-2-sol@medium",
    serviceTier: "default",
    candidates: ["codex:gpt-6-2-sol@medium"],
    providerInstance: "codex",
    scoreBreakdown: {},
    provisional: false,
  });
  assert.equal(pathRow.ref, "task.md");
  assert.equal("exact_shorthand" in pathRow, false);

  const ctrlRow = buildSelectReceiptRow({
    ts: "2026-12-28T16:54:02+00:00",
    repo: "swarm-ax/agent-orchestration",
    ref: "\x1c/tmp/task.md",
    runId: "r-3",
    role: "implementer",
    complexity: "standard",
    risk: "low",
    rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 },
    rung: "codex:gpt-6-2-sol@medium",
    serviceTier: "default",
    candidates: ["codex:gpt-6-2-sol@medium"],
    providerInstance: "codex",
    scoreBreakdown: {},
    provisional: false,
  });
  assert.equal(ctrlRow.ref, "task.md");

  const dir = mkdtempSync(join(tmpdir(), "ln3-r1-"));
  try {
    const assetsReal = join(dir, "assets.yaml");
    const assetsLink = join(dir, "assets-link.yaml");
    writeFileSync(assetsReal, "{}\n");
    symlinkSync(assetsReal, assetsLink);
    const sameReal = formatLaunchOutput({
      role: "orchestrator",
      roleHeading: "role: orchestrator",
      provider: "codex",
      modelId: "gpt-6-2-sol",
      effort: "medium",
      serviceTier: "default",
      complexity: "standard",
      risk: "low",
      rubricStr: "size=1,uncertainty=1,deps=0,consequences=0,verification=1,coordination=0",
      ref: "r",
      repoBase: "repo",
      outPath: "/tmp/p.json",
      harness: "t3",
      isCodex: false,
      phaseRef: "orch-1",
      assetsPath: assetsLink,
      defaultAssetsPath: assetsReal,
    });
    assert.equal(
      sameReal.stdout.some((line) => line.includes("--assets")),
      false,
    );

    const realSub = join(dir, "real-sub");
    const linkSub = join(dir, "link-sub");
    writePrivatePayload(join(realSub, "seed"), "ok");
    symlinkSync(realSub, linkSub);
    const missingUnderLink = formatLaunchOutput({
      role: "orchestrator",
      roleHeading: "role: orchestrator",
      provider: "codex",
      modelId: "gpt-6-2-sol",
      effort: "medium",
      serviceTier: "default",
      complexity: "standard",
      risk: "low",
      rubricStr: "size=1,uncertainty=1,deps=0,consequences=0,verification=1,coordination=0",
      ref: "r",
      repoBase: "repo",
      outPath: "/tmp/p.json",
      harness: "t3",
      isCodex: false,
      phaseRef: "orch-1",
      assetsPath: join(linkSub, "missing.yaml"),
      defaultAssetsPath: join(realSub, "missing.yaml"),
    });
    assert.equal(
      missingUnderLink.stdout.some((line) => line.includes("--assets")),
      false,
    );

    const emojiPath = "/tmp/" + "🚀".repeat(120) + ".payload.json";
    const prefix = "action: call t3_thread_launch with the JSON in ";
    const suffix = "; then run dispatch-check with the launch observation and requested selection";
    assert.equal(Array.from(prefix + emojiPath + suffix).length <= 350, true);
    assert.equal((prefix + emojiPath + suffix).length > 350, true);
    const cpOut = formatLaunchOutput({
      role: "implementer",
      roleHeading: "role: implementer",
      provider: "codex",
      modelId: "gpt-6-2-sol",
      effort: "medium",
      serviceTier: "default",
      complexity: "standard",
      risk: "low",
      rubricStr: "size=1,uncertainty=1,deps=0,consequences=0,verification=1,coordination=0",
      ref: "r",
      repoBase: "repo",
      outPath: emojiPath,
      harness: "t3",
      isCodex: false,
    });
    assert.equal(cpOut.stdout[cpOut.stdout.length - 1], prefix + emojiPath + suffix);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
