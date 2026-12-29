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

import { cases as invalidArgv } from "../../tooling/parity/twin/rows/select-short-ref-argv.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, writeDiscoveryCache } from "../host/discovery.ts";
import { pythonRegex } from "../parity/regex.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const cli = join(import.meta.dirname, "../cli.ts");
const FULL = "github.com/acme/orchard#7";
const root = mkdtempSync(join(tmpdir(), "select-short-ref-"));
after(() => rmSync(root, { recursive: true, force: true }));

type Mode = "python" | "hybrid" | "ts";
let made = 0;
// What follows a command that is not the last one.
const TAIL = pythonRegex(String.raw` or(?:, .*)? \Z`);
const SETS = pythonRegex(
  String.raw`set (ARG[0-9]+) to argument ([0-9]+) after orch\.py select`,
  "g",
);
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
  return { home, work, base: from, head, ledger, rows, run, env };
}

const PICK = ["--implementer", "claude:claude-opus-5-5", "--complexity", "standard"];
PICK.push("--risk", "low", "--available", "claude:claude-opus-5-5,codex:gpt-6-2-sol");
const REVIEW = ["select", "--role", "reviewer", ...PICK, "--run-id", "auto"];

void test("a reviewer can omit offers when discovery has a cache", () => {
  for (const [ref, exit] of [
    [FULL, 0],
    ["#7", 3],
  ] as const) {
    const at = fixture();
    const cache = join(at.home, "discovery.json");
    const assets = parseYaml(readFileSync(join(at.home, "assets.yaml"), "utf8")) as YamlMap;
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "codex",
        source: "cli",
        assets,
        now: new Date(),
        providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
      }),
    );
    at.env.AO_DISCOVERY_FILE = cache;
    at.env.AGENT_ORCHESTRATION_HARNESS = "codex";
    const argv = [
      "select",
      "--role",
      "reviewer",
      ...PICK.slice(0, -2),
      "--run-id",
      "auto",
      "--ref",
      ref,
    ];
    const result = at.run("hybrid", argv);
    assert.equal(result.rc, exit, result.out + result.err);
    assert.equal(at.rows().trim().split("\n").filter(Boolean).length, exit === 0 ? 1 : 0);
    if (exit === 3) assert.deepEqual(printed(result.out), [...argv.slice(0, -1), FULL]);
  }
});

/** Every command an action line prints, as the shell reads it with the variables it names set. */
function commands(out: string, vars: NodeJS.ProcessEnv = {}): string[][] {
  const line = out.split("\n").find((text) => text.startsWith("action: ")) ?? "";
  const texts = line.split("run orch.py ").slice(1);
  assert.ok(texts.length > 0, out);
  return texts.map((text) => {
    const command = text.replace(TAIL, "");
    const read = spawnSync("bash", ["-c", `f() { printf '%s\\0' "$@"; }; f ${command}`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...vars },
    });
    assert.equal(read.status, 0, command + read.stderr);
    return read.stdout.split("\0").slice(0, -1);
  });
}

function printed(out: string): string[] {
  const found = commands(out);
  assert.equal(found.length, 1, out);
  return found[0] ?? [];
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
    [...REVIEW, "--ref", "#7", "--pa", "src/*", "-"],
    [...REVIEW, "--ref", "#7", "--fallback", "ask", "--coordination", "٢"],
    [...REVIEW, "--ref", "#7", "--led", "~/ledger.jsonl", "--no", "a date"],
    ["select", "--implementer=fixture:model", "--ref=#7", "--rea=example"],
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

void test("argparse refusals take precedence over the short-ref hold without writing", () => {
  const at = fixture();
  for (const { argv, name, expected, pythonExit } of invalidArgv) {
    const python = at.run("python", argv);
    assert.equal(python.rc, pythonExit, name);
    assert.deepEqual(at.run("hybrid", argv), python, name);
    const native = at.run("ts", argv);
    assert.equal(native.rc, expected.exit, name);
    assert.equal(native.out, "", name);
    assert.equal(existsSync(at.ledger), false, name);
    assert.equal(existsSync(at.ledger + ".reviews.lock.sqlite"), false, name);
  }
});

const refOf = (args: readonly string[]) => args[args.indexOf("--ref") + 1];

void test("every command a refusal prints runs, and is not refused again", () => {
  const github = "https://github.com/acme/orchard.git";
  const other = fixture("https://github.com/other/repo.git");
  const gitlab = "https://gitlab.com/acme/orchard.git";
  const mr = "https://gitlab.com/acme/orchard/-/merge_requests/7";
  const issue = "https://gitlab.com/acme/orchard/-/issues/7";
  const there = "github.com/other/repo#7";
  const cases: [string | undefined, string, string[]][] = [
    [github, "#7", [FULL]],
    [gitlab, "PR-7", [mr]],
    [gitlab, "#7", [mr, issue]],
    [undefined, "#7", ["item-7", there]],
    [undefined, "7", ["item-7", there]],
    [undefined, "PR-7", ["item-7", there]],
    [undefined, "orchard#7", ["orchard-7", there]],
    [undefined, there, [there, "github.com-other-repo-7"]],
    [undefined, "https://github.com/other/repo/pull/7", ["https://github.com/other/repo/pull/7"]],
    [undefined, "https://u:secret@github.com/other/repo/pull/7", []],
    [github, there, [there, "github.com-other-repo-7"]],
    [github, "#abc", ["abc", there]],
    [github, "my-plan#2", ["my-plan-2", there]],
    [github, "#0", ["item-0", there]],
    [github, "0", ["item-0", there]],
    [github, "PR-0", ["item-0", there]],
    [github, "#PR-7", ["item-PR-7", there]],
    [github, "#", ["item-local", there]],
    [github, "a b#7 c", ["a-b-7-c", there]],
    [github, "other/repo#0", ["other-repo-0", there]],
    [github, "https://example.com/x", ["https-example.com-x", there]],
  ];
  for (const [remote, ref, wanted] of cases) {
    const at = fixture(remote ?? github);
    if (remote === undefined)
      spawnSync("git", ["remote", "remove", "origin"], {
        cwd: at.work,
        env: { PATH: process.env.PATH },
      });
    const note = JSON.stringify([remote, ref]);
    const done = at.run("hybrid", [...REVIEW, "--ref", ref]);
    assert.equal(done.rc, 3, `${note}: ${done.out}${done.err}`);
    assert.equal(at.rows(), "", note);
    assert.ok(!done.out.includes("secret"), done.out);
    const next = commands(done.out, { CHECKOUT: other.work, FULL_REF: there });
    if (wanted.length > 1 || wanted[0] === FULL || remote === gitlab)
      assert.deepEqual(next.map(refOf), wanted, note);
    for (const args of next) {
      writeFileSync(at.ledger, "");
      const again = at.run("hybrid", args);
      assert.equal(again.rc, 0, `${note} -> ${args.join(" ")}: ${again.out}${again.err}`);
      assert.notEqual(at.rows(), "", note);
      // Local work stays in this checkout; only a pull request may need another one.
      assert.equal(args.includes("--repo-dir"), refOf(args)?.includes("other/repo"), note);
    }
  }
});

void test("an argument that may not be echoed becomes a variable to set", () => {
  for (const remote of [true, false]) {
    const at = fixture();
    if (!remote)
      spawnSync("git", ["remote", "remove", "origin"], {
        cwd: at.work,
        env: { PATH: process.env.PATH },
      });
    for (const reason of [["--reason", "two\nlines"], ["--reason=two\nlines"]]) {
      const pick = ["--override", "codex:gpt-6-2-sol@high", ...reason];
      const args = [...REVIEW, "--ref", "#7", ...pick];
      writeFileSync(at.ledger, "");
      const done = at.run("hybrid", args);
      assert.equal(done.rc, 3, done.out + done.err);
      const set: NodeJS.ProcessEnv = {};
      for (const [, name = "", index] of done.out.matchAll(SETS)) set[name] = args[Number(index)];
      assert.equal(Object.keys(set).length, 1, done.out);
      const there = { CHECKOUT: fixture().work, FULL_REF: FULL };
      for (const next of commands(done.out, { ...set, ...there })) {
        assert.ok(next.includes(reason.at(-1) ?? ""), next.join(" "));
        writeFileSync(at.ledger, "");
        const again = at.run("hybrid", next);
        assert.equal(again.rc, 0, again.out + again.err);
      }
    }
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

void test("global prefixes before select apply the short-ref hold and preserve the prefix", () => {
  const prefixes: readonly (readonly string[])[] = [
    ["--harness", "codex"],
    ["--harness=codex"],
    ["--ha", "codex"],
    ["--har=codex"],
    ["--harness", "a", "--har=codex"],
    ["--harness="],
    ["--harness", "-"],
    ["--harness", "-1"],
    ["--harness", "a b"],
    ["--"],
    ["--harness", "codex", "--"],
  ];
  for (const prefix of prefixes) {
    const at = fixture();
    const args = [...prefix, ...REVIEW, "--ref", "#7"];
    for (const mode of ["hybrid", "ts"] as const) {
      const done = at.run(mode, args);
      assert.equal(done.rc, 3, `${mode} ${prefix.join(" ")}: ${done.out}${done.err}`);
      assert.deepEqual(
        printed(done.out),
        [...prefix, ...REVIEW, "--ref", FULL],
        `${mode} ${prefix.join(" ")}`,
      );
      assert.equal(at.rows(), "", `${mode} ${prefix.join(" ")}`);
    }
    const rerun = at.run("hybrid", printed(at.run("hybrid", args).out));
    assert.equal(rerun.rc, 0, `${prefix.join(" ")}: ${rerun.out}${rerun.err}`);
    assert.notEqual(at.rows(), "", prefix.join(" "));
  }
  const envPrefixed = fixture();
  envPrefixed.env.AGENT_ORCHESTRATION_HARNESS = "codex";
  const heldEnv = envPrefixed.run("hybrid", [...REVIEW, "--ref", "#7"]);
  assert.equal(heldEnv.rc, 3, heldEnv.out + heldEnv.err);
  assert.equal(envPrefixed.rows(), "");
});

void test("prefixed hold without a remote places --repo-dir after select and redacts control chars", () => {
  const at = fixture();
  const other = fixture("https://github.com/other/repo.git");
  spawnSync("git", ["remote", "remove", "origin"], {
    cwd: at.work,
    env: { PATH: process.env.PATH },
  });
  const done = at.run("hybrid", ["--harness", "codex", ...REVIEW, "--ref", "#7"]);
  assert.equal(done.rc, 3, done.out + done.err);
  assert.equal(at.rows(), "");
  for (const next of commands(done.out, {
    CHECKOUT: other.work,
    FULL_REF: "github.com/other/repo#7",
  })) {
    assert.deepEqual(next.slice(0, 3), ["--harness", "codex", "select"]);
    writeFileSync(at.ledger, "");
    const again = at.run("hybrid", next);
    assert.equal(again.rc, 0, `${next.join(" ")}: ${again.out}${again.err}`);
  }
  const newline = at.run("hybrid", ["--harness", "two\nlines", ...REVIEW, "--ref", "#7"]);
  assert.equal(newline.rc, 3, newline.out + newline.err);
  assert.ok(!newline.out.includes("two\nlines"), newline.out);
  assert.ok(newline.out.includes("set ARG2 to argument 2 after orch.py"), newline.out);
});

void test("prefixed select argument errors, full refs and started rounds keep Python's answer", () => {
  const at = fixture();
  const plain = (text: string) => text.replaceAll(IDS, "ID");
  const noOffers = [
    "select",
    "--role",
    "reviewer",
    ...PICK.slice(0, -2),
    "--run-id",
    "auto",
    "--ref",
    "#7",
  ];
  const badArgs: readonly (readonly string[])[] = [
    ["--harness", "codex", ...REVIEW, "--ref", "#7", "--risk", "lowest"],
    [
      "--ha=codex",
      "select",
      "--implementer",
      "fixture:model",
      "--ref",
      "#7",
      "--not-a-real-option",
    ],
    ["--", ...REVIEW, "--ref", "#7", "--risk", "lowest"],
    ["--", ...noOffers],
    ["--harness=", ...noOffers],
    ["--harness", "-1", ...noOffers],
    ["--ha=codex", "--harness=", ...noOffers],
    ["--harness", "codex", ...noOffers, "--assets", "absent.yaml"],
    ["--harness", "-=a b", ...REVIEW, "--ref", "#7"],
    ["--harness", "--role", ...REVIEW, "--ref", "#7"],
    ["--h", "codex", ...REVIEW, "--ref", "#7"],
  ];
  for (const argv of badArgs) {
    const py = at.run("python", argv);
    const hy = at.run("hybrid", argv);
    assert.deepEqual(hy, py, argv.join(" "));
    assert.equal(at.rows(), "", argv.join(" "));
  }
  const missingCache = at.run("hybrid", ["--harness", "codex", ...noOffers]);
  assert.equal(missingCache.rc, 1, missingCache.out + missingCache.err);
  assert.ok(missingCache.out.includes("AO_HARNESS_DISCOVERY_FILE"), missingCache.out);
  assert.equal(at.rows(), "");
  for (const refArgs of [
    ["--ref", "-1#7"],
    ["--ref", FULL, "--ref", "-1#7"],
  ] as const) {
    const box = fixture();
    const res = box.run("hybrid", ["--harness", "codex", ...REVIEW, ...refArgs]);
    assert.equal(res.rc, 3, `${refArgs.join(" ")}: ${res.out}${res.err}`);
    assert.equal(box.rows(), "", refArgs.join(" "));
  }
  const cached = fixture();
  const cache = join(cached.home, "discovery.json");
  const assets = parseYaml(readFileSync(join(cached.home, "assets.yaml"), "utf8")) as YamlMap;
  writeDiscoveryCache(
    cache,
    buildDiscoveryCache({
      harness: "codex",
      source: "cli",
      assets,
      now: new Date(),
      providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
    }),
  );
  cached.env.AO_DISCOVERY_FILE = cache;
  for (const prefix of [["--harness", "codex"], ["--harness="]] as const) {
    if (prefix[0] === "--harness=") cached.env.AGENT_ORCHESTRATION_HARNESS = "codex";
    const heldCached = cached.run("hybrid", [...prefix, ...noOffers]);
    assert.equal(heldCached.rc, 3, heldCached.out + heldCached.err);
    assert.equal(cached.rows(), "");
    const rerunCached = cached.run("hybrid", printed(heldCached.out));
    assert.equal(rerunCached.rc, 0, rerunCached.out + rerunCached.err);
    assert.notEqual(cached.rows(), "");
    writeFileSync(cached.ledger, "");
  }
  for (const prefix of [["--harness", "codex"], ["--ha=codex"], ["--"]] as const) {
    const args = [...prefix, ...REVIEW, "--ref", FULL];
    const answers = (["python", "hybrid"] as const).map((mode) => {
      const box = fixture();
      const res = box.run(mode, args);
      return { rc: res.rc, out: plain(res.out), err: res.err, rows: box.rows().length > 0 };
    });
    assert.deepEqual(answers[1], answers[0], args.join(" "));
  }
  const started = fixture();
  assert.equal(started.run("hybrid", round(started, "#7", ...TURN)).rc, 0);
  const kept = started.rows();
  const res = started.run("hybrid", ["--harness", "codex", ...REVIEW, "--ref", "#7"]);
  assert.equal(res.rc, 0, res.out + res.err);
  assert.ok(started.rows().length > kept.length);
});
