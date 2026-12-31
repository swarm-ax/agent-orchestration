// #3391: a reviewer `select` refuses a ref whose repository nothing verifies. Every review row saved
// under one stays unmatched: `review-round --selection` asks for `dispatch-check` for ever.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const cli = join(import.meta.dirname, "../cli.ts");
const FULL = "github.com/acme/orchard#7";
const root = mkdtempSync(join(tmpdir(), "select-short-ref-"));
after(() => rmSync(root, { recursive: true, force: true }));

type Mode = "python" | "hybrid" | "ts";
let made = 0;
const RUN = pythonRegex(String.raw`; run (orch\.py select .*)$`, "m");
const SELECTION = pythonRegex(String.raw` --selection ([0-9a-f]{32})`);
const IDS = pythonRegex(String.raw`[0-9a-f]{32}`, "g");

/** A checkout with one feature commit, a home of its own and an empty ledger. */
function fixture(remote = "https://github.com/acme/orchard.git") {
  const base = join(root, String(made++));
  const [home, work] = [join(base, "home"), join(base, "work")];
  mkdirSync(home, { recursive: true });
  mkdirSync(work);
  writeFileSync(
    join(home, "assets.yaml"),
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_HOST_ID: "h",
    GIT_CONFIG_NOSYSTEM: "1",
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
  git("remote", "add", "origin", remote);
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
  const rows = () => (existsSync(ledger) ? readFileSync(ledger, "utf8") : "");
  const run = (mode: Mode, args: readonly string[], cwd = work) => {
    const [program, script, extra] =
      mode === "python"
        ? ["python3", orch, { AO_ENGINE: "python", AO_NATIVE: "0", _AO_HANDED_OFF: "1" }]
        : [
            process.execPath,
            cli,
            mode === "ts" ? { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" } : { AO_ENGINE: "hybrid" },
          ];
    const done = spawnSync(program, [script, ...args], {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
    });
    return { rc: done.status, out: done.stdout, err: done.stderr };
  };
  return { home, work, base: from, head, ledger, rows, run };
}

const PICK = ["--implementer", "claude:claude-opus-5-5", "--complexity", "standard"];
PICK.push("--risk", "low", "--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol");
const REVIEW = ["select", "--role", "reviewer", ...PICK, "--run-id", "auto"];

/** The one command an action line ends with, as the shell reads it. */
function printed(out: string): string[] {
  const command = RUN.exec(out)?.[1];
  assert.ok(command !== undefined, out);
  const read = spawnSync("bash", ["-c", `orch.py() { printf '%s\\0' "$@"; }; ${command}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, CHECKOUT: "/checkout" },
  });
  return read.stdout.split("\0").slice(0, -1);
}

void test("a short ref is refused with the same command under the full ref, and writes nothing", () => {
  const at = fixture();
  for (const ref of ["#7", "7", "PR-7", "pr-7", "orchard#7"]) {
    const args = [...REVIEW, "--ref", ref, "--base", at.base, "--head", at.head];
    const done = at.run("hybrid", args);
    assert.equal(done.rc, 3, `${ref}: ${done.out}${done.err}`);
    assert.deepEqual(
      printed(done.out),
      args.map((arg) => (arg === ref ? FULL : arg)),
    );
    assert.ok(done.out.includes("action: hold selection; "));
    assert.ok(done.out.includes(`use ${FULL} in dispatch-check, review-round and land-check too`));
    assert.equal(at.rows(), "");
  }
});

void test("every form that could write a review row is refused, those Python answers too", () => {
  const at = fixture();
  const forms: string[][] = [
    ["select", ...PICK, "--run-id", "auto", "--ref", "#7"],
    ["select", "--role=reviewer", ...PICK, "--ref=#7"],
    ["select", "--rol", "reviewer", ...PICK, "--ref", "#7"],
    [...REVIEW, "--ref", "#7", "--final-review", "--base", at.base, "--head", at.head],
    [...REVIEW, "--ref", "#7", "--paths", "a.txt", "b.txt"],
    [...REVIEW, "--ref", "#7", "--full"],
    [...REVIEW, "--ref", "#7", "--catalog", "missing.yaml"],
    [...REVIEW, "--ref", "#7", "--repo-dir", at.work],
    [...REVIEW, "--ref", "#7", "--repo", "orchard"],
    [...REVIEW, "--ref", "#7", "--override", "codex:gpt-6-2-sol@high", "--reason", "x"],
  ];
  for (const args of forms) {
    const done = at.run("hybrid", args);
    assert.equal(done.rc, 3, `${args.join(" ")}: ${done.out}${done.err}`);
    assert.ok(printed(done.out).some((arg) => arg.endsWith(FULL)));
    assert.equal(at.rows(), "", args.join(" "));
  }
});

void test("without a remote that proves the item, the action names what is missing", () => {
  const cases: [string | undefined, string, string[]][] = [
    [undefined, "#7", ["--repo-dir", "/checkout", "--ref", "github.com/OWNER/REPO#7"]],
    [undefined, FULL, ["--repo-dir", "/checkout", "--ref", FULL]],
    ["https://github.com/acme/orchard.git", "github.com/other/repo#7", ["--repo-dir", "/checkout"]],
    ["https://github.com/acme/orchard.git", "#abc", ["--ref", "abc"]],
    ["https://github.com/acme/orchard.git", "my-plan#2", ["--ref", "my-plan-2"]],
  ];
  for (const [remote, ref, wanted] of cases) {
    const at = fixture();
    if (remote === undefined)
      spawnSync("git", ["remote", "remove", "origin"], {
        cwd: at.work,
        env: { PATH: process.env.PATH },
      });
    const done = at.run("hybrid", [...REVIEW, "--ref", ref]);
    assert.equal(done.rc, 3, `${ref}: ${done.out}${done.err}`);
    assert.equal(at.rows(), "");
    const command = printed(done.out);
    for (const word of wanted) assert.ok(command.includes(word), `${ref}: ${command.join(" ")}`);
  }
});

void test("the checkout --repo-dir names proves the item", () => {
  const [at, other] = [fixture("https://github.com/other/repo.git"), fixture()];
  const args = [...REVIEW, "--ref", "#7", "--repo-dir", other.work];
  assert.ok(printed(at.run("hybrid", args).out).includes(FULL));
});

void test("every other select answers as Python does", () => {
  const cases = [
    [...REVIEW, "--ref", FULL],
    [...REVIEW, "--ref", "acme/orchard#7"],
    [...REVIEW, "--ref", "https://github.com/acme/orchard/pull/7"],
    [...REVIEW, "--ref", "my-plan"],
    ["select", "--role", "reviewer", "--ref", "#7", "--available", "codex:gpt-6-2-sol"],
    ["select", "--role", "implementer", ...PICK.slice(2), "--run-id", "auto", "--ref", "#7"],
  ];
  const plain = (text: string) => text.replaceAll(IDS, "ID");
  for (const args of cases) {
    const answers = (["python", "hybrid"] as const).map((mode) => {
      const at = fixture();
      const done = at.run(mode, args);
      const refs = at
        .rows()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const row = JSON.parse(line) as Record<string, unknown>;
          return [row["event"], row["ref"], row["ref_identity"]];
        });
      return { rc: done.rc, out: plain(done.out), refs };
    });
    assert.deepEqual(answers[1], answers[0], args.join(" "));
  }
});

const round = (at: ReturnType<typeof fixture>, ref: string, ...more: string[]) => [
  "review-round",
  "--ref",
  ref,
  "--implementer",
  "claude:claude-opus-5-5@high",
  "--base",
  at.base,
  "--head",
  at.head,
  "--evidence",
  "tests",
  ...more,
];
const TURN = ["--result", "findings", "--finding-class", "follow-up=1", "--run-id", "t1"];
TURN.push("--reviewer", "codex:gpt-6-2-sol@high");

void test("an item with rounds under the short ref keeps Python's answer: its full ref cannot land", () => {
  const at = fixture();
  assert.equal(at.run("hybrid", round(at, "#7", ...TURN)).rc, 0);
  const kept = at.rows();
  for (const ref of ["#7", "PR-7"]) {
    writeFileSync(at.ledger, kept);
    const done = at.run("hybrid", [...REVIEW, "--ref", ref]);
    assert.equal(done.rc, 0, done.out + done.err);
    assert.ok(done.out.includes("dispatch reviewer codex"));
    assert.ok(at.rows().length > kept.length);
  }
});

void test("another repository's rounds under the same number do not", () => {
  const [at, other] = [fixture(), fixture("https://github.com/other/repo.git")];
  assert.equal(other.run("hybrid", round(other, "#7", ...TURN)).rc, 0);
  appendFileSync(at.ledger, other.rows());
  const done = at.run("hybrid", [...REVIEW, "--ref", "#7"]);
  assert.ok(printed(done.out).includes(FULL));
  assert.equal(at.rows(), other.rows());
});

void test("the printed command goes through to land-check, where Python's short ref loops", () => {
  const review = (at: ReturnType<typeof fixture>, mode: Mode, select: readonly string[]) => {
    const picked = at.run(mode, select);
    const selection = SELECTION.exec(picked.out)?.[1] ?? "";
    const ref = select[select.indexOf("--ref") + 1] ?? "";
    const seen = join(at.home, "seen.json");
    const observed = { provider: "codex", model: "gpt-6-2-sol", effort: "low" };
    writeFileSync(seen, JSON.stringify({ ...observed, service_tier: "default" }));
    const bind = ["dispatch-check", "--ref", ref, "--selection", selection];
    const bound = at.run(mode, [...bind, "--observed", seen, "--worker-run", "w1"]);
    assert.equal(bound.rc, 0, bound.out + bound.err);
    return at.run(mode, round(at, ref, "--result", "clean", "--selection", selection));
  };
  const old = fixture();
  const range = (at: ReturnType<typeof fixture>) => ["--base", at.base, "--head", at.head];
  const looped = review(old, "python", [...REVIEW, "--ref", "#7", ...range(old)]);
  assert.equal(looped.rc, 1);
  assert.ok(looped.out.includes("action: run orch.py dispatch-check "));

  const at = fixture();
  const refused = at.run("hybrid", [...REVIEW, "--ref", "#7", ...range(at)]);
  const recorded = review(at, "hybrid", printed(refused.out));
  assert.equal(recorded.rc, 0, recorded.out + recorded.err);
  const land = at.run("hybrid", ["land-check", "--ref", FULL, "--risk", "low", ...range(at)]);
  assert.ok(land.out.includes("action: land now"));
});

void test("without Python the refusal is the same, and a keyed one asks for a new key", () => {
  const at = fixture();
  const args = [...REVIEW, "--ref", "#7"];
  const done = at.run("ts", args);
  assert.equal(done.rc, 3, done.out + done.err);
  assert.equal(done.out, at.run("hybrid", args).out);
  const keyed = at.run("ts", [...args, "--idempotency-key", "k1"]);
  assert.equal(keyed.rc, 3, keyed.out + keyed.err);
  assert.ok(keyed.out.includes("new --idempotency-key"));
  assert.equal(at.rows(), "");
  const full = args.map((arg) => (arg === "#7" ? FULL : arg));
  assert.equal(at.run("ts", [...full, "--idempotency-key", "k2"]).rc, 0);
});
