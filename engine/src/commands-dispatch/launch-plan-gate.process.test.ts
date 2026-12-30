import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { skillFile } from "../skill-dir.ts";
import { resolvePlanPath } from "./launch-plan-read.ts";
import { runLaunch } from "./launch.ts";
import { guarded } from "./result.ts";

const g = (models: string) =>
  `groups: [{ name: g, models: [${models}], status: ok, used_percent: 10, resets_at: 2030-01-02T00:00:00+00:00 }]`;
const ASSETS_CODEX_ONLY = `version: 1\nproviders:\n  - id: codex\n    status: ok\n    ${g("gpt-6-2-sol, gpt-6-1-terra, gpt-6-luna")}\n`;
const VALID_SINGLE_PLAN =
  "# Wave plan\n\n## Current state\n\n- State: running\n- Owner: coordinator\n";
const INVALID_SINGLE_PLAN = "# Wave plan\n\nNo current state section here.\n";
const INVALID_MULTI_PLAN =
  "# Wave plan\n\n## Current state\n\n| Item | State | Needs owner |\n| --- | --- | --- |\n| First slice | queued | no |\n";

function box(t: test.TestContext, assets = ASSETS_CODEX_ONLY) {
  const cwd = mkdtempSync(join(tmpdir(), "ln5b1-launch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = join(cwd, ".config/agent-orchestration");
  mkdirSync(join(state, "plans"), { recursive: true });
  mkdirSync(join(cwd, ".agents"));
  writeFileSync(join(cwd, ".agents/orchestration.md"), "- Repo-name: orchard\n");
  const assetsPath = join(state, "assets.yaml");
  writeFileSync(assetsPath, assets);
  writeFileSync(join(cwd, "brief.txt"), "GOAL: Execute slice.\n");
  const env: Record<string, string | undefined> = {
    HOME: cwd,
    PATH: process.env.PATH,
    _AO_HANDED_OFF: "1",
    LANG: "C.UTF-8",
    TZ: "UTC",
  };
  return {
    cwd,
    state,
    plans: join(state, "plans"),
    env,
    assetsPath,
    repoRoot: cwd,
    payload: join(cwd, "task.payload.json"),
    plainPayload: join(cwd, "task.payload.txt"),
  };
}

const pyLaunch = (ctx: ReturnType<typeof box>, args: string[] = ["task.launch.yaml"]) =>
  spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });

function asHandled(py: ReturnType<typeof pyLaunch>) {
  assert.ifError(py.error);
  return { status: "handled", exitCode: py.status, stdout: py.stdout, stderr: py.stderr };
}

function specYaml(fields: Record<string, string>): string {
  return (
    Object.entries(fields)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n") + "\n"
  );
}

function writeOrchSpec(
  ctx: ReturnType<typeof box>,
  title: string,
  extra: Record<string, string> = {},
): void {
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    specYaml({
      role: "orchestrator",
      title: JSON.stringify(title),
      repo: ".",
      brief: "brief.txt",
      available: "[codex:gpt-6-2-sol]",
      rubric:
        "{ size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }",
      ...extra,
    }),
  );
}

for (const tc of [
  { name: "missing plan file", multi: false, content: undefined },
  { name: "single-item plan missing Current state", multi: false, content: INVALID_SINGLE_PLAN },
  { name: "multi-item plan missing ID column", multi: true, content: INVALID_MULTI_PLAN },
]) {
  await test(`differential parity: ${tc.name} removes stale payload and exits 1`, (t) => {
    const ctx = box(t, ASSETS_CODEX_ONLY);
    if (tc.content !== undefined) writeFileSync(join(ctx.plans, "bad.md"), tc.content);
    writeFileSync(ctx.payload, '{"modelSelection":{},"clientRequestId":"stale"}\n');
    writeOrchSpec(ctx, "bad plan", {
      plan: ".config/agent-orchestration/plans/bad.md",
      ...(tc.multi ? { multi_item: "true" } : {}),
    });
    const py = pyLaunch(ctx);
    assert.equal(py.status, 1, py.stdout + py.stderr);
    assert.equal(existsSync(ctx.payload), false);
    writeFileSync(ctx.payload, '{"modelSelection":{},"clientRequestId":"stale"}\n');
    const ts = runLaunch(["task.launch.yaml"], ctx);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, 1);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(existsSync(ctx.payload), false);
  });
}

await test("a whole-plan hold removes the selected stale output", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(
    join(ctx.plans, "paused.md"),
    '# Paused\n\n## Current state\n\n<!-- orch:paused {"plan": "hold"} -->\n',
  );
  writeOrchSpec(ctx, "paused wave", { plan: ".config/agent-orchestration/plans/paused.md" });
  const out = join(ctx.cwd, "custom.json");
  const stale = '{"modelSelection":{},"clientRequestId":"stale"}\n';
  writeFileSync(ctx.payload, stale);
  const args = ["task.launch.yaml", "--out", "custom.json"];
  writeFileSync(out, stale);
  const py = pyLaunch(ctx, args);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("action: hold plan paused until the owner resumes it"));
  assert.equal(existsSync(out), false);
  writeFileSync(out, stale);
  assert.deepEqual(runLaunch(args, ctx), asHandled(py));
  assert.equal(existsSync(out), false);
  assert.equal(readFileSync(ctx.payload, "utf8"), stale);
});

await test("F1a: link/../wave.md follows symlink before collapsing .. and holds on paused target", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  mkdirSync(join(ctx.cwd, "real/nested"), { recursive: true });
  writeFileSync(join(ctx.cwd, "wave.md"), VALID_SINGLE_PLAN);
  writeFileSync(
    join(ctx.cwd, "real/wave.md"),
    '# Wave\n\n## Current state\n\n<!-- orch:paused {"plan": "hold"} -->\n',
  );
  symlinkSync(join(ctx.cwd, "real/nested"), join(ctx.cwd, "link"));
  writeOrchSpec(ctx, "symlink wave", { plan: "link/../wave.md" });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.equal(py.stdout.includes("action: hold plan wave"), true);
  assert.equal(existsSync(ctx.payload), false);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.deepEqual(ts, asHandled(py));
  assert.equal(existsSync(ctx.payload), false);
});

await test("F1b: quoted plan with trailing space is preserved and rejected like Python", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(join(ctx.cwd, "wave.md"), VALID_SINGLE_PLAN);
  writeOrchSpec(ctx, "trailing space wave", { plan: '"wave.md "' });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.equal(existsSync(ctx.payload), false);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, 1);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(existsSync(ctx.payload), false);
});

await test("F1c: invalid UTF-8 symlink target defers without opening a different plan", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  // Route the U+FFFD fallback branch to an ASCII final destination (#861#issuecomment-8174960677)
  // so following the lossy replacement string would reach a valid ASCII plan instead of deferring.
  mkdirSync(join(ctx.cwd, "ascii-dest/n"), { recursive: true });
  writeFileSync(join(ctx.cwd, "ascii-dest/wave.md"), VALID_SINGLE_PLAN);
  mkdirSync(join(ctx.cwd, "\uFFFD"), { recursive: true });
  symlinkSync(join(ctx.cwd, "ascii-dest/n"), join(ctx.cwd, "\uFFFD/n"));
  const setup = spawnSync(
    "python3",
    [
      "-c",
      'import os,sys; d=sys.argv[1].encode(); os.makedirs(d+b"/\\xff/n",exist_ok=True); open(d+b"/\\xff/wave.md","wb").write(b"# W\\n\\n## Current state\\n\\n<!-- orch:paused {\\"plan\\": \\"hold\\"} -->\\n"); os.symlink(b"\\xff/n",d+b"/badlink")',
      ctx.cwd,
    ],
    { encoding: "utf8" },
  );
  assert.equal(setup.status, 0, setup.stderr);
  writeOrchSpec(ctx, "invalid utf8 symlink", { plan: "badlink/../wave.md" });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.equal(py.stdout.includes("action: hold plan wave"), true);
  assert.equal(existsSync(ctx.payload), false);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.deepEqual(ts, { status: "defer", reason: "plan path needs Python" });
  assert.equal(existsSync(ctx.payload), false);
});

await test("F2: invalid plan with default harness removes only .payload.json, preserving .payload.txt", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(join(ctx.plans, "bad.md"), INVALID_SINGLE_PLAN);
  const staleJson = '{"modelSelection":{},"clientRequestId":"stale"}\n';
  const staleTxt = "<!-- orch.py launch payload -->\nkeep me\n";
  writeFileSync(ctx.payload, staleJson);
  writeFileSync(ctx.plainPayload, staleTxt);
  writeOrchSpec(ctx, "bad plan dual", { plan: ".config/agent-orchestration/plans/bad.md" });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.equal(existsSync(ctx.payload), false);
  assert.equal(existsSync(ctx.plainPayload), true);
  assert.equal(readFileSync(ctx.plainPayload, "utf8"), staleTxt);
  writeFileSync(ctx.payload, staleJson);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, 1);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(existsSync(ctx.payload), false);
  assert.equal(existsSync(ctx.plainPayload), true);
  assert.equal(readFileSync(ctx.plainPayload, "utf8"), staleTxt);
});

await test("F3: provider without effort_key removes stale payload and matches Python output", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY.replace("id: codex", "id: custompool"));
  const staleJson = '{"modelSelection":{},"clientRequestId":"stale"}\n';
  writeFileSync(ctx.payload, staleJson);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    specYaml({
      role: "implementer",
      title: '"no effort key"',
      repo: ".",
      brief: "brief.txt",
      available: "[custompool:gpt-6-2-sol]",
      rubric:
        "{ size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }",
    }),
  );
  const py = pyLaunch(ctx);
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.equal(existsSync(ctx.payload), false);
  writeFileSync(ctx.payload, staleJson);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, 1);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(existsSync(ctx.payload), false);
});

await test("resolvePlanPath expands HOME and resolves double slash and long finite link chains", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const specAbs = join(ctx.cwd, "task.launch.yaml");
  assert.equal(resolvePlanPath(specAbs, "~/wave.md", ctx.cwd), join(ctx.cwd, "wave.md"));
  assert.equal(resolvePlanPath(specAbs, "//server/wave.md"), "/server/wave.md");
  assert.deepEqual(
    guarded(() => ({
      status: "handled",
      exitCode: 0,
      stdout: resolvePlanPath(specAbs, "wave\0.md"),
      stderr: "",
    })),
    { status: "defer", reason: "plan path needs Python" },
  );
  symlinkSync("loop-b", join(ctx.cwd, "loop-a"));
  symlinkSync("loop-a", join(ctx.cwd, "loop-b"));
  assert.deepEqual(
    guarded(() => ({
      status: "handled",
      exitCode: 0,
      stdout: resolvePlanPath(specAbs, "loop-a"),
      stderr: "",
    })),
    { status: "defer", reason: "plan path symlink loop" },
  );
  writeFileSync(join(ctx.cwd, "chain-0.md"), VALID_SINGLE_PLAN);
  for (let i = 1; i <= 41; i++) {
    symlinkSync(`chain-${i - 1}.md`, join(ctx.cwd, `chain-${i}.md`));
  }
  assert.equal(resolvePlanPath(specAbs, "chain-41.md"), join(ctx.cwd, "chain-0.md"));
  symlinkSync(".", join(ctx.cwd, "here"));
  assert.equal(resolvePlanPath(specAbs, "here/here/chain-41.md"), join(ctx.cwd, "chain-0.md"));
});

await test("F1 (PR #2808): compiled orchestrator with invalid plan and --paths /abs defers before plan-check", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(
    join(ctx.cwd, "compiled-brief.txt"),
    "GOAL: Coordinate wave.\nCONTEXT / KNOWN FACTS: One item.\nVERIFICATION: Run checks.\n",
  );
  writeFileSync(join(ctx.plans, "bad.md"), INVALID_SINGLE_PLAN);
  const staleJson = '{"modelSelection":{},"clientRequestId":"stale"}\n';
  writeFileSync(ctx.payload, staleJson);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    specYaml({
      role: "orchestrator",
      title: '"compiled bad plan"',
      repo: ".",
      brief_inputs: "compiled-brief.txt",
      plan: ".config/agent-orchestration/plans/bad.md",
      available: "[codex:gpt-6-2-sol]",
      rubric:
        "{ size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }",
    }),
  );
  const py = pyLaunch(ctx, ["task.launch.yaml", "--paths", "/abs"]);
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.equal(
    py.stdout.includes(
      "action: replace the --paths entry '/abs' with a normalized repo-relative glob",
    ),
    true,
    py.stdout,
  );
  writeFileSync(ctx.payload, staleJson);
  const ts = runLaunch(["task.launch.yaml", "--paths", "/abs"], ctx);
  assert.deepEqual(ts, {
    status: "handled",
    exitCode: py.status,
    stdout: py.stdout,
    stderr: py.stderr,
  });
  assert.equal(existsSync(ctx.payload), false);
});

for (const kind of ["directory", "invalid UTF-8", "invalid pause marker"]) {
  await test(`explicit plan with ${kind} reports the Python pause diagnostic`, (t) => {
    const ctx = box(t);
    const path = join(ctx.cwd, "bad.md");
    if (kind === "directory") mkdirSync(path);
    else if (kind === "invalid UTF-8") writeFileSync(path, Buffer.from([0xff]));
    else writeFileSync(path, VALID_SINGLE_PLAN + "<!-- orch:paused broken -->\n");
    writeOrchSpec(ctx, "bad plan", { plan: "bad.md" });
    const py = pyLaunch(ctx);
    assert.equal(py.status, 1, py.stdout + py.stderr);
    assert.ok(py.stdout.includes("error: cannot check owner pause scope"));
    assert.deepEqual(runLaunch(["task.launch.yaml"], ctx), asHandled(py));
  });
}

await test("scanned holds follow plan slug order and retain malformed-plan notes", (t) => {
  const ctx = box(t);
  writeOrchSpec(ctx, "match");
  for (const filename of ["a-.md", "a.md"])
    writeFileSync(
      join(ctx.plans, filename),
      VALID_SINGLE_PLAN + '<!-- orch:paused {"ref match": "wait"} -->\n',
    );
  writeFileSync(join(ctx.plans, "b.md"), Buffer.from([0xff]));
  const py = pyLaunch(ctx);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("note: unreadable pause state in ~/"));
  assert.ok(py.stdout.includes("action: hold ref a/match"));
  assert.deepEqual(runLaunch(["task.launch.yaml"], ctx), asHandled(py));
});

await test("unreadable plans past the cap are summarized like Python", (t) => {
  const ctx = box(t);
  writeOrchSpec(ctx, "match");
  for (let n = 10; n < 21; n++)
    writeFileSync(join(ctx.plans, `bad-${String(n)}.md`), Buffer.from([0xff]));
  writeFileSync(
    join(ctx.plans, "z-paused.md"),
    VALID_SINGLE_PLAN + '<!-- orch:paused {"ref match": "wait"} -->\n',
  );
  const py = pyLaunch(ctx);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("note: … 1 more (rerun with --full)"));
  assert.deepEqual(runLaunch(["task.launch.yaml"], ctx), asHandled(py));
});

await test("a sidecar the shared reader defers leaves the stale output untouched", (t) => {
  const ctx = box(t);
  writeOrchSpec(ctx, "unrelated", { plan: "plan.md" });
  writeFileSync(
    join(ctx.cwd, "plan.md"),
    VALID_SINGLE_PLAN + '<!-- orch:paused {"ref match": "wait"} -->\n',
  );
  writeFileSync(join(ctx.cwd, "plan.threads.json"), "{");
  const stale = '{"modelSelection":{},"clientRequestId":"stale"}\n';
  writeFileSync(ctx.payload, stale);
  assert.deepEqual(runLaunch(["task.launch.yaml"], ctx), {
    status: "defer",
    reason: "a pause lists child threads",
  });
  assert.equal(readFileSync(ctx.payload, "utf8"), stale);
});
