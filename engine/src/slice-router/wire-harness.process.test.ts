import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import { PORTED_COMMANDS } from "./router.ts";
import { allowsPrefix, invocation } from "./wire-root.ts";

const cli = testCliEntry();
function run(home: string, python: boolean, args: string[], env: Record<string, string> = {}) {
  const command: [string, string] = python
    ? ["python3", skillFile("scripts/orch.py")]
    : [process.execPath, cli];
  const result = spawnSync(command[0], [command[1], ...args], {
    cwd: home,
    encoding: "utf8",
    timeout: 30000,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      AO_ENGINE: "ts",
      ...(python ? { _AO_HANDED_OFF: "1" } : {}),
      ...env,
    },
  });
  assert.ifError(result.error);
  return [result.status, result.stdout, result.stderr];
}

for (const prefix of [[], ["--harness", "demo"]]) {
  await test("keyed log rejects a changed harness after " + (prefix[1] ?? "no prefix"), (t) => {
    const args = "log --event friction --ref r --repo r --note n --idempotency-key k1".split(" ");
    const keyedLog = (python: boolean) => {
      const home = mkdtempSync(join(tmpdir(), "wire-key-"));
      execFileSync("git", ["init", "-q", home]);
      t.after(() => rmSync(home, { recursive: true, force: true }));
      assert.equal(run(home, python, [...prefix, ...args])[0], 0);
      return run(home, python, ["--harness", "other", ...args]);
    };
    const oracle = keyedLog(true);
    assert.equal(oracle[0], 1);
    assert.deepEqual(keyedLog(false), oracle);
  });
}

await test("prefixed followups retries keep the explicit harness", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wire-followups-"));
  execFileSync("git", ["init", "-q", home]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const kind of ["ui-review", "resume"]) {
    const add = ["followups", "--add", "--kind", kind, "--ref", "r1", "--needs", "pool:engine"];
    assert.equal(run(home, true, add)[0], 0);
  }
  for (const edit of [["--done"], ["--rekey", "--ref", "r2"]]) {
    const [flag = "", ...rest] = edit;
    const args = ["--harness", "demo", "followups", flag, "r1", ...rest];
    const oracle = run(home, true, args);
    assert.ok(String(oracle[1]).includes("orch.py --harness demo followups " + flag));
    assert.deepEqual(run(home, false, args), oracle);
  }
});

await test("a prefixed command outside the verified list is left to Python", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wire-unlisted-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const command of [
    ["followups"],
    ["board", "--nudge"],
    ["exhaust", "pool", "limit"],
    ["log", "--help"],
  ]) {
    const args = ["--harness", "demo", ...command];
    const [status, stdout, stderr] = run(home, false, args, { AO_ALLOW_PYTHON: "0" });
    assert.deepEqual([status, stdout], [1, ""], command.join(" "));
    assert.ok(String(stderr).includes("--harness"), String(stderr));
  }
});

function checkout(t: TestContext, retroLane: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "wire-prefixed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = join(dir, "seed");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], {
      cwd: seed,
      encoding: "utf8",
    }).trim();
  mkdirSync(seed);
  const policy = "## Orchestration\n- Repo-name: demo\n";
  const retro = '- Retro lanes: {"default": "direct"}\n- Retro land: required-checks\n';
  writeFileSync(join(seed, "AGENTS.md"), policy + (retroLane ? retro : ""));
  writeFileSync(join(seed, "selection.yaml"), "version: 1\nproviders: [{id: codex, status: ok}]\n");
  writeFileSync(
    join(seed, "threads.json"),
    '{"threads": [{"threadId": "worker", "status": "idle"}]}',
  );
  writeFileSync(
    join(seed, "severity.yaml"),
    [
      "harnesses:",
      "  demo:",
      "    preferences:",
      "      severity_scale:",
      ...["harness override", "high", "medium", "low", "informational"].map(
        (description, level) => `        P${level}: ${description}`,
      ),
      "",
    ].join("\n"),
  );
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/demo.git");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("commit", "-q", "--allow-empty", "-m", "head");
  const head = git("rev-parse", "HEAD");
  return { dir, seed, base, head };
}

type Shape = {
  args: string[];
  native?: boolean;
  says?: string;
};
type Route = {
  success: Shape;
  choice?: Shape;
  retry: Shape;
};

const scores = [
  "--size",
  "2",
  "--uncertainty",
  "1",
  "--deps",
  "2",
  "--consequences",
  "1",
  "--verification",
  "1",
  "--coordination",
  "2",
];
const available = ["--available", "codex:gpt-6-2-sol"];
const expected = ["--ref", "r", "--expected", "codex:gpt-5.4@high"];

// Each success and native retry must work with the bridge disabled. Retry inputs exercise the
// route's own retry or refusal. classify, severity, policy and snapshot have no gate retry.
// Reads use only the copied checkout and assets. No route may touch a live forge, and pure
// queries and choice errors must leave the checkout unchanged.
const matrix = {
  classify: {
    success: { args: scores, native: true },
    choice: { args: ["--size", "9", ...scores.slice(2)] },
    retry: { args: ["--size", "2"] },
  },
  surface: {
    success: { args: ["--phases", "1"], native: true },
    retry: { args: ["--phases", "3", "--children", "4", "--owner-steers"] },
  },
  severity: {
    success: { args: ["--assets", "severity.yaml"], native: true, says: "P0: harness override" },
    retry: { args: ["--assets", "missing.yaml"] },
  },
  policy: {
    success: { args: ["--review-required", "yes"], native: true },
    choice: { args: ["--review-required", "yesx"] },
    retry: { args: ["--repo", "missing"] },
  },
  select: {
    success: {
      args: [
        ...available,
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--assets",
        "selection.yaml",
      ],
      native: true,
    },
    choice: { args: ["--available", "codex:gpt-5.4", "--role", "reviwer"], native: true },
    retry: { args: ["--available", "x:unknown"] },
  },
  "dispatch-check": {
    success: {
      args: [
        "--ref",
        "r",
        "--expected",
        "codex:gpt-6-2-sol@high",
        "--provider",
        "codex",
        "--model",
        "gpt-6-2-sol",
        "--effort",
        "high",
        "--service-tier",
        "default",
        "--worker-run",
        "worker",
      ],
      native: true,
    },
    choice: { args: [...expected, "--role", "reviwer"], native: true },
    retry: { args: [...expected, "--selection", "missing"] },
  },
  scope: {
    success: { args: ["--base", "{base}", "--head", "{head}"], native: true },
    choice: { args: ["--base", "main", "--role", "implementor"], native: true },
    retry: {
      args: [
        "--base",
        "{base}",
        "--head",
        "{head}",
        "--ref",
        "#12",
        "--author",
        "claude:claude-opus-5-5@high",
        "--author-role",
        "implementer",
        "--ledger",
        "{scope-ledger}",
        "--full",
      ],
      native: true,
      says: "retry: orch.py --harness=demo scope",
    },
  },
  "review-round": {
    success: { args: ["--ref", "r", "--text-only"], native: true },
    choice: { args: ["--ref", "x", "--result", "claen"], native: true },
    retry: { args: ["--ref", "r", "--run-id", "worker", "--base", "{base}", "--head", "{head}"] },
  },
  "land-check": {
    success: {
      args: ["--ref", "PR-1", "--risk", "low", "--plan", "--base", "{base}", "--head", "{head}"],
      native: true,
    },
    choice: { args: ["--ref", "x", "--risk", "hgh"], native: true },
    retry: {
      args: ["--ref", "o/r#1", "--risk", "low", "--base", "a".repeat(40), "--head", "b".repeat(40)],
      native: true,
      says: "retry: orch.py --harness demo land-check",
    },
  },
  "retro-check": {
    success: { args: ["--repo", "demo"], native: true },
    choice: { args: ["--repo", "demo", "--landing-lane", "direc"] },
    retry: {
      args: ["--repo", "demo", "--landing-lane", "direct", "--base", "{base}", "--head", "{head}"],
      native: true,
      says: "orch.py --harness demo land-check",
    },
  },
  snapshot: {
    success: { args: ["--from", "t3", "threads.json", "--out", "out.json"], native: true },
    choice: { args: ["threads.json", "--from", "code"], native: true },
    retry: { args: ["--from", "t3", "missing.json"] },
  },
} satisfies Record<string, Route>;

function state(home: string) {
  // The row ID and timestamp are generated per write. Explicit receipt fingerprints are compared.
  const rowMetadata = pythonRegex(`"(ts|idempotency_key)"(: ?)"[^"]+"`, "g");
  return Object.fromEntries(
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.startsWith(join(home, "home", ".git")))
      .map(({ name, parentPath }) => {
        const path = join(parentPath, name);
        const contents = path.endsWith(".lock.sqlite")
          ? "<SQLite lock>"
          : readFileSync(path, "utf8")
              .replaceAll(home, "<home>")
              .replaceAll(rowMetadata, '"$1"$2"<generated>"');
        return [path.slice(home.length + 1), contents];
      }),
  );
}

type Mode = "python" | "engine" | "native";

function exercise(
  { dir, seed, base, head }: ReturnType<typeof checkout>,
  mode: Mode,
  command: string,
  shape: Shape,
  keyed: boolean,
) {
  // The receipt fingerprint includes absolute paths. Reset this path from the seed for each engine.
  const runDir = join(dir, "run");
  const home = join(runDir, "home");
  cpSync(seed, home, { recursive: true });
  if (
    command === "scope" ||
    command === "dispatch-check" ||
    command === "surface" ||
    command === "land-check"
  ) {
    const local = join(home, ".local", "state", "agent-orchestration");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "host-id"), "a".repeat(32) + "\n");
  }
  if (command === "dispatch-check") {
    const config = join(home, ".config", "agent-orchestration");
    mkdirSync(config, { recursive: true });
    cpSync(join(home, "selection.yaml"), join(config, "assets.yaml"));
  }
  if (command === "retro-check" && shape.args.length === 2) {
    rmSync(join(home, ".git"), { recursive: true });
    rmSync(join(home, "AGENTS.md"));
  }
  const args = shape.args.map((arg) =>
    arg
      .replace("{base}", base)
      .replace("{head}", head)
      .replace("{scope-ledger}", join(runDir, "ledger.jsonl")),
  );

  if (keyed) args.push("--idempotency-key", "k1");
  const env = {
    ...(mode === "native" ? { AO_ALLOW_PYTHON: "0" } : {}),
    ...(command === "dispatch-check" && keyed ? { AO_LEDGER_CACHE: "0" } : {}),
  };
  const trace = (keyed ? ["demo", "demo", "other"] : ["demo"]).map((harness) =>
    run(home, mode === "python", ["--harness=" + harness, command, ...args], env).map((part) =>
      typeof part === "string" ? part.replaceAll(home, "<home>") : part,
    ),
  );
  const files = state(runDir);
  rmSync(runDir, { recursive: true });
  return { trace, files };
}

await test("the differential covers the whole prefixed allowlist", () => {
  const allowed = PORTED_COMMANDS.filter((command) =>
    allowsPrefix(invocation(["--harness=demo", command], {})),
  );
  assert.deepEqual(new Set(Object.keys(matrix)), new Set(allowed));
});

for (const [command, route] of Object.entries<Route>(matrix)) {
  for (const [kind, shape] of Object.entries<Shape | undefined>({
    ...route,
    keyed: route.success,
  })) {
    if (shape === undefined) continue;
    await test(`prefixed ${command}: ${kind}`, (t) => {
      const initial = checkout(t, command === "retro-check" && kind === "retry");
      const keyed = kind === "keyed";
      const oracle = exercise(initial, "python", command, shape, keyed);
      const [[code, stdout, stderr] = []] = oracle.trace;
      if (kind === "success" || keyed) assert.equal(code, 0, String(stdout) + String(stderr));
      if (kind === "choice") assert.ok(String(stderr).includes("invalid choice"), String(stderr));
      if (shape.says !== undefined) assert.ok(String(stdout).includes(shape.says), String(stdout));
      assert.deepEqual(exercise(initial, "engine", command, shape, keyed), oracle);
      if (shape.native === true && !keyed) {
        assert.deepEqual(exercise(initial, "native", command, shape, false), oracle);
      }
    });
  }
}
