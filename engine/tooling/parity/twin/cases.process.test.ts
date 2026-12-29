import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { bwrapWorks } from "./box.ts";
import { runCases, type TwinCase } from "./case-runner.ts";

const CONFIG = "home/.config/agent-orchestration";
const FIXTURE = `import os, pathlib, subprocess, sys
mode = sys.argv[1]
candidate = os.getenv("MUTATE") == "yes"
cfg = pathlib.Path.home() / ".config/agent-orchestration"
plan, ledger = cfg / "plan", cfg / "ledger.jsonl"
if mode.startswith("defer"):
    if candidate and mode == "defer-write":
        plan.write_text("unexpected")
    if candidate and mode == "defer-forge":
        subprocess.run(["gh", "api", "", "good"], check=True)
    if candidate and mode == "defer-stdout":
        print("unexpected")
    reason = "different" if candidate and mode == "defer-reason" else "unsupported"
    if candidate:
        print(f"error: {reason}\\naction: this orch fixture call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers", file=sys.stderr)
        sys.exit(0 if mode == "defer-exit" else 1)
    if os.getenv("SIDE") == "base" and mode != "defer-lost-answer":
        print("old answer")
    sys.exit(0)
if mode == "git-isolation":
    remotes = subprocess.check_output(["git", "remote"]).decode()
    if candidate:
        assert remotes == "origin\\n"
        assert not (pathlib.Path.cwd() / "hook-ran").exists()
if candidate and mode == "bridge":
    subprocess.run(["python3", os.environ["AO_PYTHON_CLI"]], check=False)
if candidate and mode == "signal":
    os.kill(os.getpid(), 9)
retry = plan.exists()
if not (candidate and mode == "missing-write"):
    wrong = candidate and ((mode == "first-only" and not retry) or (mode == "retry-only" and retry))
    plan.write_text("wrong" if wrong else "done")
if candidate and mode == "tmp-write":
    (pathlib.Path(os.environ["TMPDIR"]) / "extra").write_text("extra")
if candidate and mode == "extra-write":
    (cfg / "extra").write_text("extra")
if candidate and mode == "write-mode":
    plan.chmod(0o700)
if candidate and mode == "rewrite-ledger":
    ledger.write_bytes(ledger.read_bytes().replace(b"seed", b"SEED"))
if candidate and mode == "delete-ledger-retry" and retry:
    ledger.unlink()
else:
    with ledger.open("ab") as stream:
        stream.write(b"append" if candidate and mode == "ledger-newline" else b"append\\n")
if candidate and mode == "extra-forge":
    subprocess.run(["gh", "api", "", "extra"], check=True)
if not (candidate and mode == "missing-forge"):
    args = ["gh", "api", "", "good"]
    if candidate and mode == "changed-forge":
        args[1] = "pr"
    if candidate and mode == "empty-forge":
        args[3] = "bad"
    body = b"other" if candidate and mode == "changed-body" else bytes([0, 255, 10])
    reply = subprocess.check_output(args, input=body)
    assert reply == body
print("different" if candidate and mode == "stdout" else "ok")
print("different reason" if candidate and mode == "reason" else "reason", file=sys.stderr)
sys.exit(3 if candidate and mode == "exit" else 0)
`;

const mutations = [
  ["exit", 0, "exit 3"],
  ["stdout", 0, "stdout differs"],
  ["reason", 0, "stderr differs"],
  ["extra-write", 0, "file .*extra differs"],
  ["tmp-write", 0, "file tmp/extra differs"],
  ["missing-write", 0, "file .*plan differs"],
  ["write-mode", 0, "file .*plan differs"],
  ["rewrite-ledger", 0, "ledger bytes differ"],
  ["ledger-newline", 0, "ledger bytes differ"],
  ["delete-ledger-retry", 1, "ledger bytes differ"],
  ["extra-forge", 0, "forge calls differ"],
  ["missing-forge", 0, "forge calls differ"],
  ["changed-forge", 0, "forge calls differ"],
  ["empty-forge", 0, "forge calls differ"],
  ["changed-body", 0, "forge calls differ"],
  ["defer-lost-answer", 0, "candidate deferred where base and Python agree"],
  ["first-only", 0, "file .*plan differs"],
  ["retry-only", 1, "file .*plan differs"],
  ["defer-write", 0, "deferral wrote .*plan"],
  ["defer-exit", 0, "deferral exit 0"],
  ["defer-stdout", 0, "deferral printed stdout"],
  ["defer-reason", 0, "deferral reason differs"],
  ["defer-forge", 0, "deferral called the forge"],
  ["bridge", 0, "invoked the Python bridge"],
  ["signal", 0, "exit 137"],
] as const;

function row(name: string): TwinCase {
  return {
    name,
    argv: [name],
    files: { [`${CONFIG}/ledger.jsonl`]: "seed\n" },
    expected: name.startsWith("defer") ? { reason: "unsupported", exit: 1 } : "answer",
    forge: "cat",
    git: name === "git-isolation",
  };
}

void test("case table rejects broken candidates on their failing phase", () => {
  if (!bwrapWorks()) return;
  const tmp = mkdtempSync(join(tmpdir(), "case-table-self-test-"));
  try {
    const script = join(tmp, "engine.py");
    writeFileSync(script, FIXTURE);
    const spec = { command: ["python3", script] };
    const rows = [
      ...mutations.map(([name]) => row(name)),
      row("equal"),
      row("defer-equal"),
      row("git-isolation"),
    ];
    const { results } = runCases(rows, "fixture", {
      python: spec,
      base: { ...spec, env: { SIDE: "base" } },
      candidate: { ...spec, env: { MUTATE: "yes" } },
    });
    for (const [index, [name, phase, expected]] of mutations.entries()) {
      const result = results[index];
      assert.equal(result?.name, name);
      assert.match(result.phases[phase]?.failure ?? "", new RegExp(expected, "u"), name);
      if (["first-only", "retry-only", "delete-ledger-retry"].includes(name))
        assert.equal(result.phases[1 - phase]?.failure, undefined, name);
    }
    for (const { name, phases } of results.slice(mutations.length))
      assert.deepEqual(
        phases.map(({ failure }) => failure),
        [undefined, undefined],
        name,
      );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

void test("a case sets its links, its working folder and HOME", () => {
  if (!bwrapWorks()) return;
  const tmp = mkdtempSync(join(tmpdir(), "case-table-place-test-"));
  try {
    const script = join(tmp, "place.py");
    writeFileSync(
      script,
      `import os, sys
if os.getenv("MUTATE") == "yes":
    print(os.getenv("HOME"), os.path.basename(os.getcwd()), os.readlink(sys.argv[1]))
else:
    print(sys.argv[2])
`,
    );
    const spec = { command: ["python3", script] };
    const place = { expected: "answer", links: { "work/link": "docs/gone" } } as const;
    const inDocs = { ...place, cwd: "docs", files: { "work/docs/guide.md": "x\n" } };
    const { results } = runCases(
      [
        { ...place, name: "own home", argv: ["link", "{home} work docs/gone"] },
        { ...inDocs, name: "no home", argv: ["../link", "None docs docs/gone"], home: null },
        { ...inDocs, name: "empty home", argv: ["../link", " docs docs/gone"], home: "" },
      ],
      "fixture",
      { python: spec, base: spec, candidate: { ...spec, env: { MUTATE: "yes" } } },
    );
    for (const { name, phases } of results)
      assert.deepEqual(
        phases.map(({ failure }) => failure),
        [undefined, undefined],
        name,
      );
    const outside = { ...place, name: "outside", argv: [], links: { "../link": "x" } };
    assert.throws(
      () => runCases([outside], "fixture", { python: spec, base: spec, candidate: spec }),
      /invalid fixture path/u,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

void test("setup git ignores inherited settings and hooks", () => {
  if (!bwrapWorks()) return;
  const tmp = mkdtempSync(join(tmpdir(), "case-table-git-test-"));
  try {
    const script = join(tmp, "engine.py");
    writeFileSync(script, FIXTURE);
    writeFileSync(join(tmp, "post-commit"), "#!/bin/sh\ntouch hook-ran\n", { mode: 0o700 });
    const global = join(tmp, "gitconfig");
    writeFileSync(global, `[core]\n hooksPath = ${tmp}\n`);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global, GIT_DIR: join(tmp, "wrong-git-dir") };
    const source = `
      import { runCases } from ${JSON.stringify(new URL("./case-runner.ts", import.meta.url).href)};
      const spec = { command: ["python3", ${JSON.stringify(script)}] };
      const { results } = runCases([${JSON.stringify(row("git-isolation"))}], "fixture",
        { python: spec, base: spec, candidate: { ...spec, env: { MUTATE: "yes" } } });
      if (results[0].phases.some(({failure}) => failure)) throw new Error(JSON.stringify(results));
    `;
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
      env,
      encoding: "utf8",
      timeout: 25_000,
    });
    assert.equal(out.status, 0, String(out.stderr || out.error));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

void test("the CLI handoff and Python executables hit the veto", () => {
  if (!bwrapWorks()) return;
  const root = new URL("../../../../", import.meta.url).pathname;
  const entry = join(root, "engine/src/cli.ts");
  const oracle = { command: ["/bin/true"] };
  const candidates = [
    { command: [process.execPath, entry], env: { AO_ALLOW_PYTHON: "1", AO_ENGINE: "ts" } },
    { command: ["/usr/bin/python3", "-c", "pass"] },
    {
      command: ["/bin/sh", "-c", 'exec /usr/bin/env -i HOME="$HOME" /usr/bin/python3 -V'],
    },
    {
      command: [
        "/bin/sh",
        "-c",
        'test "$(command -v python3)" = "${PATH%%:*}/python3" && exec python3 -V',
      ],
    },
  ];
  for (const candidate of candidates) {
    const { results } = runCases(
      [
        {
          name: "source-handoff",
          argv:
            candidate.command[0] === process.execPath
              ? [
                  "review-round",
                  "--dirty",
                  "--ref",
                  "item-7",
                  "--run-id",
                  "pass-1",
                  "--repo",
                  "fixture",
                ]
              : [],
          expected: "answer",
        },
      ],
      "fixture",
      { python: oracle, base: oracle, candidate: { ...candidate, source: root } },
    );
    assert.deepEqual(
      results[0]?.phases.map(({ failure }) => failure),
      ["invoked the Python bridge", "invoked the Python bridge"],
      candidate.command.join(" "),
    );
  }
});

void test("the bridge file is vetoed independently of the Python executable", () => {
  if (!bwrapWorks()) return;
  const source = mkdtempSync(join(tmpdir(), "case-bridge-test-"));
  try {
    const python = join(source, "interpreter");
    copyFileSync("/usr/bin/python3", python);
    mkdirSync(join(source, "engine"));
    const bridge = join(source, "engine/bridge.py");
    writeFileSync(bridge, "");
    const oracle = { command: ["/bin/true"] };
    const { results } = runCases(
      [{ name: "bridge-bind", argv: [], expected: "answer" }],
      "fixture",
      { python: oracle, base: oracle, candidate: { command: [python, "-IB", bridge], source } },
    );
    assert.deepEqual(
      results[0]?.phases.map(({ failure }) => failure),
      ["invoked the Python bridge", "invoked the Python bridge"],
    );
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
});
