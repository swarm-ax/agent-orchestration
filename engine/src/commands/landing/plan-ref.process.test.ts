// Native landing plan transfer and discovery, compared with the Python CLI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runWithoutPython } from "../shared/standalone.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
  git,
} from "./node-compositor-fixture.test.ts";

// Ordinary GitHub reads answer only overlap or discovery, before queue detection and locks.
// Unknown identities and newly supported exact matches defer without recording, fetching or caching.
// External adapters defer before launch. Keyed replay and JSON wrapping precede this route.
// Transfers and unresolved moves precede overlap, then unverified binding, then label conflicts.
// One-call samples links first, ordinary reads replace links last. Clearing skips the reviews lock.
// Observed status, disclosure, permission and typed LAND precede chain publication outside this slice.
const cli = new URL("../../cli.ts", import.meta.url).pathname;
const target = "github.com/org/demo#7";
const plan = "plan-x";

function fixture(t: TestContext) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { dir, repo, base, head, assets } = fx;
  const [bin, work] = [join(dir, "bin"), join(dir, "work")];
  mkdirSync(bin);
  const seen = join(dir, "handoff.txt");
  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    env: fx.env,
  }).stdout.trim();
  // Records the working files when the engine first hands the command to Python.
  const shim = `#!/bin/sh\ncase "$1" in */adapter) ;; *) [ -e '${seen}' ] || (cd '${work}' && grep -r '' . | sort) > '${seen}';; esac\n`;
  writeFileSync(join(bin, "python3"), `${shim}exec '${python}' "$@"\n`);
  chmodSync(join(bin, "python3"), 0o755);
  const live = { repo: "github.com/org/demo", target, base, head, base_ref: "main" };
  const calls = join(dir, "calls");
  const adapter = makeAdapter(
    join(dir, "adapter"),
    `open(${JSON.stringify(calls)}, "a").write("x")\nprint(${JSON.stringify(JSON.stringify(live))})`,
  );
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify(live));
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(work, "receipt.json")];
  const env = { ...fx.env, AO_ENGINE_SHADOW: "0", AO_NO_DAEMON: "1", LANG: "C.UTF-8" };
  const files = () =>
    readdirSync(work, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => [name, readFileSync(join(work, name), "utf8")] as const);
  function reset(
    rows:
      | "plan"
      | "ambiguous"
      | "cap"
      | "missing"
      | "discovery"
      | "history"
      | "dirty"
      | "candidate" = "plan",
  ) {
    rmSync(work, { recursive: true, force: true });
    rmSync(seen, { force: true });
    rmSync(calls, { force: true });
    mkdirSync(work);
    const review = (ref: string) => {
      const identity = { version: 1, kind: "local", namespace: "demo", local_id: ref };
      const row = {
        repo: "demo",
        ref,
        base,
        head,
        ts: "2026-12-25T09:00:00Z",
        ref_identity: identity,
      };
      appendRow(ledger, { ...row, event: "implementation", model: "gpt-5.4", role: "implementer" });
      appendRow(ledger, {
        ...cleanRow(ref, base, head, `review-${ref}`),
        ref_identity: identity,
        ...(rows === "dirty" ? { dirty: true } : {}),
        ...(rows === "candidate"
          ? { candidate_sha256: "a".repeat(64), candidate_parent: "b".repeat(40) }
          : {}),
      });
    };
    if (rows === "missing") writeFileSync(ledger, "");
    else if (rows === "discovery") appendRow(ledger, cleanRow(target, base, head, "own"));
    else review(plan);
    if (rows === "ambiguous") review("plan-y");
    if (rows === "history") review(plan);
    if (rows === "cap")
      appendRow(ledger, {
        event: "review-cap",
        repo: "demo",
        ref: plan,
        decision: "ask",
        ts: "2026-12-25T11:00:00Z",
      });
  }
  const shared = [
    "land-check",
    "--ref",
    target,
    "--repo",
    repo,
    "--risk",
    "low",
    "--base",
    base,
    "--head",
    head,
    "--ledger",
    ledger,
    "--assets",
    assets,
  ];
  const args = (ref: string, source: readonly string[]) => [
    ...shared,
    "--target",
    target,
    "--write-receipt",
    receipt,
    ...source,
    `--plan-ref=${ref}`,
  ];
  const run = (mode: "ts" | "python", argv: readonly string[], standalone = false) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...argv], {
      cwd: repo,
      encoding: "utf8",
      input: "",
      timeout: 40_000,
      env: {
        ...env,
        ...(standalone ? { AO_ALLOW_PYTHON: "0" } : {}),
        AO_ENGINE: mode,
        PATH: `${bin}:${fx.env["PATH"] ?? ""}`,
      },
    });
    return { exitCode: status, stdout, stderr };
  };
  const receiptText = () => (existsSync(receipt) ? readFileSync(receipt, "utf8") : null);
  return {
    args,
    bin,
    assets,
    base,
    head,
    ledger,
    receipt,
    adapter,
    shared,
    receiptText,
    env,
    files,
    reset,
    repo,
    run,
    calls,
    seen,
    live: ["--adapter", adapter],
    file: ["--forge-state", state],
  };
}

for (const [name, ref, source, rows, code, message] of [
  ["transfers an exact reviewed plan", plan, "live", "plan", 0, "pass the receipt"],
  ["names the overlapping plan", "plan-y", "live", "plan", 3, `--plan-ref ${plan}`],
  [
    "requires a reviewed plan",
    plan,
    "live",
    "missing",
    3,
    "find it with orch.py land-check --plan",
  ],
  [
    "refuses two matching plans",
    plan,
    "live",
    "ambiguous",
    3,
    "find it with orch.py land-check --plan",
  ],
  ["includes the plan's cap decision without a base", plan, "live", "cap", 3, "review-round --cap"],
  ["rejects an empty label", "", "live", "plan", 3, "pass a local plan label"],
  ["rejects a forge label", target, "live", "plan", 3, "pass a local plan label"],
  [
    "rejects Unicode labels with a state file",
    "tâche",
    "file",
    "plan",
    3,
    "pass a local plan label",
  ],
  ["rejects a forge state file", plan, "file", "plan", 3, "pass a local plan label"],
] as const) {
  void test(`land-check --plan-ref ${name}`, (t) => {
    const fx = fixture(t);
    const argv = fx.args(ref, fx[source]);
    fx.reset(rows);
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    const external = message !== "pass a local plan label";
    assert.equal(direct.status, external ? "defer" : "handled", JSON.stringify(direct));
    assert.ok(!existsSync(fx.calls));

    fx.reset(rows);
    const ts = fx.run("ts", argv);
    const receipt = fx.receiptText();
    assert.equal(existsSync(fx.seen), external);
    fx.reset(rows);
    const python = fx.run("python", argv);
    assert.deepEqual(ts, python);
    if (!external) assert.deepEqual(direct, { status: "handled", ...python });
    else {
      fx.reset(rows);
      const standalone = runWithoutPython(() => landCheckCmd(argv, { cwd: fx.repo, env: fx.env }));
      assert.deepEqual(standalone, { status: "handled", ...python });
    }
    assert.equal(python.exitCode, code, python.stdout + python.stderr);
    assert.ok(python.stdout.includes(message), python.stdout);
    assert.equal(fx.receiptText(), receipt);
    assert.equal(receipt !== null, code === 0);
  });
}

void test("land-check --plan discovers a reviewed range without writes", (t) => {
  const fx = fixture(t);
  const argv = [...fx.shared, "--plan"];
  fx.reset("discovery");
  const before = fx.files();
  const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
  assert.equal(direct.status, "handled", JSON.stringify(direct));
  assert.deepEqual(fx.files(), before);
  const python = fx.run("python", argv);
  assert.deepEqual(direct, { status: "handled", ...python });
  assert.equal(python.exitCode, 0);
  assert.ok(python.stdout.includes("to verify landing"));
  assert.deepEqual(fx.files(), before);
  assert.ok(!existsSync(fx.calls));
});

for (const [rows, extra, reason, message] of [
  ["history", [], "plan transfer implementation history", "hold landing"],
  ["dirty", [], "plan transfer ledger history", "current evidence is from a dirty tree"],
  [
    "candidate",
    [],
    "plan transfer ledger history",
    "candidate not applied: commit parent differs from the reviewed checkout HEAD",
  ],
  ["plan", ["--repo-name", "other"], "plan transfer ledger identity", "overlaps"],
] as const) {
  void test(`land-check --plan-ref defers ${extra.length > 0 ? "a repository mismatch" : rows} before writing`, (t) => {
    const fx = fixture(t);
    const argv = [...fx.args(plan, fx.live), ...extra];
    fx.reset(rows);
    const before = fx.files();
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    assert.equal(direct.status, "defer", reason);
    assert.ok(!existsSync(fx.calls));
    assert.deepEqual(fx.files(), before);

    const ts = fx.run("ts", argv);
    assert.ok(existsSync(fx.seen), "engine did not hand off to Python");
    const ledger = (before[0]?.[1] ?? "").trimEnd().split("\n");
    assert.deepEqual(
      readFileSync(fx.seen, "utf8").trimEnd().split("\n"),
      ledger.map((line) => `./ledger.jsonl:${line}`).sort(),
    );
    const receipt = fx.receiptText();
    fx.reset(rows);
    const python = fx.run("python", argv);
    assert.deepEqual(ts, python);
    assert.ok(python.stdout.includes(message), python.stdout);
    assert.equal(fx.receiptText(), receipt);
    if (rows !== "candidate") {
      assert.equal(python.exitCode, 3, python.stdout + python.stderr);
      assert.equal(receipt, null);
    }
  });
}

function github(fx: ReturnType<typeof fixture>, invalidLink = false, empty = false) {
  const { base, head, calls, bin } = fx;
  const pull = {
    number: 7,
    state: "open",
    draft: false,
    head: { sha: head },
    base: { ref: "main", sha: base, repo: { full_name: "org/demo" } },
  };
  const branch = { ref: "refs/heads/main", object: { type: "commit", sha: base } };
  const links = {
    data: {
      repository: {
        pullRequest: {
          headRefOid: head,
          baseRefName: "main",
          closingIssuesReferences: {
            nodes: empty
              ? []
              : [
                  { number: 42, repository: { nameWithOwner: "org/demo" } },
                  ...(invalidLink
                    ? [{ number: "ABC-7", repository: { nameWithOwner: "o/r" } }]
                    : []),
                ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$*" in
*/pulls/*) echo pull >> '${calls}'; echo '${JSON.stringify(pull)}';;
*/git/ref/*) echo branch >> '${calls}'; echo '${JSON.stringify(branch)}';;
*closingIssuesReferences*) echo links >> '${calls}'; echo '${JSON.stringify(links)}';;
*) echo unexpected >> '${calls}'; exit 1;;
esac
`,
    { mode: 0o755 },
  );
  return { ...fx.env, PATH: bin + ":" + process.env.PATH };
}

for (const [label, variant, expected] of [
  ["plan_x", "single", "--plan-ref plan_x"],
  ["tâche", "single", "--plan-ref 'tâche'"],
  ["plan-x", "single", "--plan-ref plan-x"],
  ["plan_x", "ambiguous", "--plan "],
  ["plan_x", "boundary", "--plan "],
  ["plan_x", "later", "--plan-ref plan_x"],
  ["plan_x", "missing", "--plan "],
  ["plan_x", "foreign", "review-round --cap"],
  ["plan_x", "extends", "; then run orch.py land-check --plan-ref plan_x"],
  ["plan_x", "repeated", "--plan "],
  ["plan_x", "padded", "--plan-ref plan_x"],
  ["plan_x", "bad-link", "defer"],
  ["plan_x", "unknown-impl", "defer"],
  ["plan_x", "mismatch", "defer"],
  ["plan_x", "conflict", "review-round --cap"],
  ["plan_x", "exact", "defer"],
  ["plan_x", "unknown", "defer"],
] as const) {
  void test(`plan-ref SSH inferred range ${label} ${variant}`, (t) => {
    const fx = fixture(t);
    const prior = fx.head;
    if (variant === "extends") {
      git(fx.repo, ["commit", "--allow-empty", "-m", "next"]);
      fx.head = git(fx.repo, ["rev-parse", "HEAD"]);
    }
    const env = github(fx, variant === "bad-link");
    git(fx.repo, ["remote", "set-url", "origin", "git@github.com:org/demo.git"]);
    const argv = fx
      .args(variant === "exact" ? label : "other", ["--adapter", "github"])
      .filter((x) => !["--base", "--head", fx.base, prior].includes(x))
      .map((x) =>
        variant === "extends" && x === fx.repo
          ? "."
          : variant === "extends" && x === fx.ledger
            ? "../work/ledger.jsonl"
            : x,
      );
    if (variant === "conflict") argv.push("--repo-name", "different");
    const reset = () => {
      fx.reset(variant === "ambiguous" ? "ambiguous" : variant === "missing" ? "missing" : "plan");
      let rows = readFileSync(fx.ledger, "utf8")
        .replaceAll(plan, label)
        .replaceAll('"ref":"tâche"', '"ref":"t-che"');
      if (variant === "mismatch")
        rows = rows.replace('"namespace":"demo"', '"namespace":"foreign"');
      if (variant === "repeated") rows += rows;
      if (variant === "padded") rows = rows.replaceAll(fx.base, " " + fx.base.toUpperCase() + " ");
      if (variant === "unknown-impl")
        rows +=
          JSON.stringify({
            event: "implementation",
            ref: "42",
            repo: "demo",
            base: fx.base,
            head: fx.head,
          }) + "\n";
      if (variant === "foreign") rows = rows.replaceAll("demo", "elsewhere");
      const boundary =
        JSON.stringify({
          event: "implementation",
          repo: "demo",
          ref: target,
          base: fx.base,
          head: fx.head,
          ref_identity: {
            version: 1,
            kind: "pr",
            authority: "github.com",
            repo_path: "org/demo",
            item_id: "7",
            proof: { fetch: "github.com/org/demo" },
          },
        }) + "\n";
      if (variant === "boundary") rows = boundary + rows;
      if (variant === "later") rows += boundary;
      if (variant === "unknown")
        rows +=
          JSON.stringify({ ...cleanRow("unknown", fx.base, fx.head, "r"), ref_identity: {} }) +
          "\n";
      writeFileSync(fx.ledger, rows);
      writeFileSync(fx.receipt, "existing");
      return fx.files();
    };
    const before = reset();
    const direct = landCheckCmd(argv, { cwd: fx.repo, env });
    assert.deepEqual(fx.files(), before);
    if (expected === "defer") {
      assert.equal(direct.status, "defer", JSON.stringify(direct));
      if (variant === "bad-link")
        assert.deepEqual(direct, { status: "defer", reason: "plan transfer live proof" });
      return;
    }
    const calls = readFileSync(fx.calls, "utf8");
    reset();
    const python = fx.run("python", argv);
    assert.equal(python.exitCode, 3, JSON.stringify(python));
    assert.ok(python.stdout.includes(expected), python.stdout);
    assert.ok(
      python.stdout.includes("--base " + fx.base) && python.stdout.includes("--head " + fx.head),
      python.stdout,
    );
    assert.deepEqual(direct, { status: "handled", ...python });
    assert.equal(calls, "pull\nbranch\nlinks\n");
    assert.equal(calls, readFileSync(fx.calls, "utf8"));
    assert.deepEqual(fx.files(), before);
  });
}

for (const [link, code] of [
  ["github.com/o/r#ABC-7", 3],
  ["github.com/o/r#8", 0],
  ["bad", 3],
] as const) {
  void test(`plan-ref external transport and D1(a) ${link}`, (t) => {
    const fx = fixture(t);
    const argv = fx.args(plan, fx.live);
    makeAdapter(
      fx.adapter,
      `open(${JSON.stringify(fx.calls)}, "a").write("x")\nprint(${JSON.stringify(JSON.stringify({ repo: "github.com/org/demo", target, base: fx.base, head: fx.head, base_ref: "main", linked_issues: ["github.com/o/r#1", link] }))})`,
    );
    const reset = () => {
      fx.reset();
      writeFileSync(fx.receipt, "existing");
      return fx.files();
    };
    const before = reset();
    assert.equal(landCheckCmd(argv, { cwd: fx.repo, env: fx.env }).status, "defer");
    assert.ok(!existsSync(fx.calls));
    assert.deepEqual(fx.files(), before);
    const ts = fx.run("ts", argv);
    const files = fx.files();
    assert.equal(readFileSync(fx.calls, "utf8"), "x");
    if (link.endsWith("ABC-7")) assert.deepEqual(files, before);
    reset();
    const python = fx.run("python", argv);
    assert.equal(python.exitCode, code, python.stdout);
    assert.deepEqual(ts, python);
    assert.equal(readFileSync(fx.calls, "utf8"), "x");
    if (link !== "bad") assert.deepEqual(files, fx.files());
  });
}

// A move precedes overlap, discovery and exact transfer. Never record it as a gate.
// Only the previous plain HTTPS transfer can continue through binding and its lock recheck.
for (const route of [
  "overlap",
  "discovery",
  "transfer",
  "local",
  "target",
  "skill",
  "exact",
  "links",
  "ssh",
  "dirty",
] as const) {
  void test(`plan admission sibling ${route}`, (t) => {
    const fx = fixture(t);
    const move = ["overlap", "discovery", "transfer"].includes(route);
    const exact = ["transfer", "exact", "links", "ssh", "dirty"].includes(route);
    const env = github(fx, false, route !== "links");
    if (!exact || route === "ssh")
      git(fx.repo, ["remote", "set-url", "origin", "git@github.com:org/demo.git"]);
    writeFileSync(fx.assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
    const argv = fx
      .args(exact ? plan : "other", ["--adapter", "github"])
      .filter((x) => !["--base", "--head", fx.base, fx.head].includes(x));
    const reset = () => {
      fx.reset(route === "discovery" ? "missing" : route === "dirty" ? "dirty" : "plan");
      const friction = {
        event: "friction",
        repo: "demo",
        component: "project",
        ref: "github.com/oldorg/demo#7",
      };
      if (route === "overlap" || route === "skill")
        appendRow(fx.ledger, {
          ...friction,
          component: route === "skill" ? "skill:agent-orchestration" : "project",
          ref: "github.com-oldorg-demo#7",
          ref_identity: {
            version: 1,
            kind: "pr",
            authority: "github.com",
            repo_path: "oldorg/demo",
            item_id: "7",
            proof: { fetch: "github.com/oldorg/demo" },
          },
        });
      else if (move) appendRow(fx.ledger, friction);
      else if (route === "local" || route === "target")
        appendRow(fx.ledger, { ...friction, ref: route === "local" ? plan : target });
      return fx.files();
    };
    const before = reset();
    const direct = landCheckCmd(argv, { cwd: fx.repo, env });
    const files = fx.files();
    const calls = readFileSync(fx.calls, "utf8");
    if (route !== "exact") assert.deepEqual(files, before);
    if (["links", "ssh", "dirty"].includes(route)) {
      assert.equal(direct.status, "defer", JSON.stringify(direct));
      return;
    }
    reset();
    const python = fx.run("python", argv);
    if (move) {
      assert.ok(python.stdout.includes("preferences.review.repo_transfers"), python.stdout);
      assert.equal(python.exitCode, 3);
      assert.deepEqual(fx.files(), before);
      assert.equal(direct.status, "defer", JSON.stringify(direct));
      return;
    }
    assert.equal(python.exitCode, route === "exact" ? 0 : 3, python.stdout);
    assert.deepEqual(direct, { status: "handled", ...python });
    assert.equal(calls, readFileSync(fx.calls, "utf8"));
    const comparable = (items: typeof files) =>
      items.map(([name, data]) => [
        name,
        name.endsWith(".lock.sqlite") ? data.startsWith("SQLite format 3") : data,
      ]);
    assert.deepEqual(comparable(files), comparable(fx.files()));
    if (route === "exact") {
      reset();
      assert.deepEqual(fx.run("ts", argv, true), python);
      assert.ok(!existsSync(fx.seen));
      assert.equal(calls, readFileSync(fx.calls, "utf8"));
      assert.deepEqual(comparable(files), comparable(fx.files()));
    }
  });
}

void test("plan admission sibling keeps exact cap and guards standalone friction", (t) => {
  const fx = fixture(t);
  const env = github(fx, false, true);
  writeFileSync(fx.assets, "  landing:\n    merge_queue: off\n", { flag: "a" });
  fx.reset();
  appendRow(fx.ledger, { event: "friction", repo: "demo", ref: "github.com/oldorg/demo#7" });
  const before = fx.files();
  const standalone = runWithoutPython(() =>
    landCheckCmd(fx.args(plan, fx.live), { cwd: fx.repo, env }),
  );
  assert.equal(standalone.status, "defer");
  assert.deepEqual(fx.files(), before);
  const argv = fx.args(plan, ["--adapter", "github"]);
  fx.reset("cap");
  const direct = landCheckCmd(argv, { cwd: fx.repo, env });
  fx.reset("cap");
  const python = fx.run("python", argv);
  assert.equal(python.exitCode, 3);
  assert.deepEqual(direct, { status: "handled", ...python });
});
