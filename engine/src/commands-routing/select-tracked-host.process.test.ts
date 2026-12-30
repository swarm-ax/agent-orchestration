import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { fixture, pythonSelect } from "../../tooling/parity/select-journal-fixture.ts";
import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { gatesLockPath, reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runSelect } from "./entry.ts";

const SELECTION_HEX = pythonRegex(String.raw`(?<=--selection )[0-9a-f]{32}\b`, "g");
const GATE_WARNING =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";

const OFFERS = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
const BASE_ARGS = ["--available", OFFERS, "--complexity", "standard", "--risk", "low"];
const IMPL_REF = [...BASE_ARGS, "--role", "implementer", "--ref", "item-7"];
const REV_REF = [
  ...BASE_ARGS,
  "--role",
  "reviewer",
  "--implementer",
  "gpt-6-2-sol",
  "--ref",
  "item-7",
];

const HOST_ASSETS = [
  "version: 1",
  "preferences:",
  "  pay_per_use: never",
  "  selection: {receipt_ttl_hours: 876000}",
  "  ledger:",
  '    repo_aliases: {orchard-old: orchard, "huerto-añejo": orchard}',
  "providers:",
  "  - id: claude",
  "    status: ok",
  "    aliases: {claude-local: [bramble-account]}",
  "  - id: codex",
  "    status: ok",
  "    policy: spend-first",
  "    aliases: {codex-local: [thistle-account], t3: [sorrel-account]}",
  "",
].join("\n");

const AVOID_TWIG_ASSETS = [
  "version: 1",
  "preferences:",
  "  pay_per_use: never",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "    policy: avoid",
  "    aliases: {t3: [twig]}",
  "",
].join("\n");

const LEGACY_ROWS =
  [
    JSON.stringify({
      event: "select",
      ts: "2026-12-01T10:10:00+00:00",
      repo: "orchard",
      ref: "item-7",
      run_id: "legacy-1",
      role: "implementer",
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
    }),
    JSON.stringify({
      event: "review-round",
      ts: "2026-12-01T10:13:00+00:00",
      repo: "orchard",
      ref: "item-7",
      run_id: "rev-1",
      role: "reviewer",
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "high",
      result: "clean",
    }),
  ].join("\n") + "\n";

const OTHER_GATE_INDEX =
  JSON.stringify({
    "select:orchard/PR-99": {
      gate: "select",
      ref: "orchard/PR-99",
      reason: "stop-3",
      inputs: null,
      grants: {},
      followups: [],
    },
  }) + "\n";

function legacyRounds(repo: string, count: number): string {
  return (
    Array.from({ length: count }, (_, index) =>
      JSON.stringify({
        event: "review-round",
        ts: `2026-12-01T10:1${index}:00+00:00`,
        repo,
        ref: "item-7",
        run_id: `rev-${repo}-${index + 1}`,
        role: "reviewer",
        provider: "codex",
        model: "gpt-6-2-sol",
        effort: "high",
        result: "findings",
      }),
    ).join("\n") + "\n"
  );
}

function maskBoundAutoId(stdout: string, rowLine: string) {
  const row = JSON.parse(rowLine) as Record<string, unknown>;
  delete row.ts;
  delete row.idempotency_key;
  delete row.host_id;
  const ids = [...stdout.matchAll(SELECTION_HEX)].map((m) => m[0]);
  const [id] = ids;
  if (typeof row.run_id === "string" && ids.length === 1 && id !== undefined) {
    assert.equal(row.run_id, id, "written run_id must equal printed --selection");
    row.run_id = "<auto-1>";
    return { stdout: stdout.replaceAll(id, "<auto-1>"), row };
  }
  return { stdout, row };
}

function cleanHarnessEnv(env: Readonly<Record<string, string | undefined>>) {
  const copy = { ...env };
  delete copy.AGENT_ORCHESTRATION_HARNESS;
  delete copy.T3CODE_THREAD_ID;
  delete copy.CODEX_THREAD_ID;
  return copy;
}

const t3Env = (env: Readonly<Record<string, string | undefined>>) => ({
  ...cleanHarnessEnv(env),
  T3CODE_THREAD_ID: "t-1",
});

for (const [name, args] of [
  [
    "tracked implementer with host-shape aliases, ttl and legacy rows",
    [...IMPL_REF, "--run-id", "auto"],
  ],
  [
    "tracked reviewer with host-shape aliases, ttl and legacy rows",
    [...REV_REF, "--run-id", "auto"],
  ],
  [
    "default implementer role with rubric and auto run-id",
    [
      ...BASE_ARGS,
      "--ref",
      "item-7",
      "--rubric",
      "size=1,uncertainty=1,deps=1,consequences=1,verification=1,coordination=1",
      "--run-id",
      "auto",
    ],
  ],
] as const) {
  await test(`parity: ${name}`, () =>
    fixture((box) => {
      writeFileSync(box.env.assetsPath, HOST_ASSETS);
      writeFileSync(box.ledger, LEGACY_ROWS);
      const native = guardDefer(["select", ...args], () =>
        runSelect([...args], { ...box.env, env: t3Env(box.env.env) }),
      );
      assert.equal(native.kind, "handled");
      assert.equal(native.exitCode, 0);
      const nativeRow = readFileSync(box.ledger, "utf8").trim().split("\n").at(-1) ?? "";
      const nativeMasked = maskBoundAutoId(native.stdout, nativeRow);
      fixture((other) => {
        writeFileSync(other.env.assetsPath, HOST_ASSETS);
        writeFileSync(other.ledger, LEGACY_ROWS);
        const oracle = pythonSelect(
          { ...other, env: { ...other.env, env: t3Env(other.env.env) } },
          [...args],
        );
        assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
        const oracleRow = readFileSync(other.ledger, "utf8").trim().split("\n").at(-1) ?? "";
        const oracleMasked = maskBoundAutoId(oracle.stdout, oracleRow);
        assert.equal(nativeMasked.stdout, oracleMasked.stdout);
        assert.equal(native.stderr, oracle.stderr);
        assert.deepEqual(nativeMasked.row, oracleMasked.row);
      });
    }));
}

await test("F1: no harness env with t3: [twig] on avoid codex pool never dispatches or writes a receipt", () =>
  fixture((box) => {
    writeFileSync(box.env.assetsPath, AVOID_TWIG_ASSETS);
    const args = [
      "--available",
      "twig:gpt-6-2-sol",
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "item-7",
      "--run-id",
      "auto",
    ];
    const before = readFileSync(box.ledger);
    const native = guardDefer(["select", ...args], () =>
      runSelect(args, {
        ...box.env,
        env: cleanHarnessEnv(box.env.env),
        selectHooks: { beforeLock: () => assert.fail("F1 must not acquire a lock or write") },
      }),
    );
    assert.equal(
      native.kind,
      "defer",
      `expected fail-closed defer, got: ${JSON.stringify(native)}`,
    );
    assert.deepEqual(readFileSync(box.ledger), before);
    const oracle = pythonSelect(
      { ...box, env: { ...box.env, env: cleanHarnessEnv(box.env.env) } },
      args,
    );
    assert.equal(oracle.status, 3, oracle.stdout + oracle.stderr);
    const rows = readFileSync(box.ledger, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { event?: string });
    assert.equal(
      rows.some((row) => row.event === "select-receipt"),
      false,
    );
  }));

await test("F1: active t3 harness enforces t3: [twig] policy: avoid on codex pool", () =>
  fixture((box) => {
    writeFileSync(box.env.assetsPath, AVOID_TWIG_ASSETS);
    const args = [
      "--available",
      "claude:claude-opus-5-5,twig:gpt-6-2-sol",
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "item-7",
      "--run-id",
      "auto",
    ];
    const native = guardDefer(["select", ...args], () =>
      runSelect(args, { ...box.env, env: t3Env(box.env.env) }),
    );
    assert.equal(native.kind, "handled");
    assert.equal(native.exitCode, 0);
    assert.ok(native.stdout.includes("dispatch claude/claude-opus-5-5"), native.stdout);
    const nativeRow = readFileSync(box.ledger, "utf8").trim().split("\n").at(-1) ?? "";
    const nativeMasked = maskBoundAutoId(native.stdout, nativeRow);
    fixture((other) => {
      writeFileSync(other.env.assetsPath, AVOID_TWIG_ASSETS);
      const oracle = pythonSelect(
        { ...other, env: { ...other.env, env: t3Env(other.env.env) } },
        args,
      );
      assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
      const oracleRow = readFileSync(other.ledger, "utf8").trim().split("\n").at(-1) ?? "";
      const oracleMasked = maskBoundAutoId(oracle.stdout, oracleRow);
      assert.equal(nativeMasked.stdout, oracleMasked.stdout);
      assert.deepEqual(nativeMasked.row, oracleMasked.row);
    });
  }));

await test("F2: gates.json.lock.sqlite is acquired while still holding .reviews.lock.sqlite", () =>
  fixture((box) => {
    writeFileSync(box.env.assetsPath, HOST_ASSETS);
    const realLedger = realpathSync.native(box.ledger);
    const gatesIndex = `${realLedger}.gates.json`;
    writeFileSync(gatesIndex, OTHER_GATE_INDEX);
    const reviewsLock = reviewsLockPath(realLedger);
    const gatesLock = gatesLockPath(gatesIndex);
    const args = [...IMPL_REF, "--run-id", "auto"];
    const events: string[] = [];
    const origExec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
      ?.value as DatabaseSync["exec"];
    const origClose = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "close")
      ?.value as DatabaseSync["close"];
    const origLocation = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "location")
      ?.value as (() => string) | undefined;
    const opened = new WeakMap<DatabaseSync, string>();
    const tag = (db: DatabaseSync): string => {
      let known = opened.get(db);
      if (known === undefined) {
        const loc = origLocation?.call(db) ?? "";
        known = loc === reviewsLock ? "reviews" : loc === gatesLock ? "gates" : "other";
        opened.set(db, known);
      }
      return known;
    };
    DatabaseSync.prototype.exec = function (sql: string) {
      const res = origExec.call(this, sql);
      const kind = tag(this);
      if (kind !== "other" && sql.trim().toUpperCase() === "BEGIN IMMEDIATE")
        events.push(`${kind}:lock`);
      return res;
    };
    DatabaseSync.prototype.close = function () {
      const kind = tag(this);
      if (kind !== "other") events.push(`${kind}:close`);
      return origClose.call(this);
    };
    try {
      const native = guardDefer(["select", ...args], () =>
        runSelect(args, { ...box.env, env: t3Env(box.env.env) }),
      );
      assert.equal(native.kind, "handled");
      assert.equal(native.exitCode, 0);
    } finally {
      DatabaseSync.prototype.exec = origExec;
      DatabaseSync.prototype.close = origClose;
    }
    assert.deepEqual(events, ["reviews:lock", "gates:lock", "gates:close", "reviews:close"]);
  }));

for (const [label, args, makeUnusable] of [
  ["unbound implementer", IMPL_REF, (lock: string) => mkdirSync(lock)],
  ["unbound reviewer", REV_REF, (lock: string) => mkdirSync(lock)],
  [
    "bound implementer (directory)",
    [...IMPL_REF, "--run-id", "auto"],
    (lock: string) => mkdirSync(lock),
  ],
  [
    "bound implementer (mode 0644)",
    [...IMPL_REF, "--run-id", "auto"],
    (lock: string) => {
      writeFileSync(lock, "not-a-db");
      chmodSync(lock, 0o644);
    },
  ],
] as const) {
  await test(`F2: unusable gates lock (${label}) warns and returns dispatch action like Python`, () =>
    fixture((box) => {
      writeFileSync(box.env.assetsPath, HOST_ASSETS);
      const gatesIndex = `${realpathSync.native(box.ledger)}.gates.json`;
      writeFileSync(gatesIndex, OTHER_GATE_INDEX);
      makeUnusable(gatesLockPath(gatesIndex));
      const native = guardDefer(["select", ...args], () =>
        runSelect([...args], { ...box.env, env: t3Env(box.env.env) }),
      );
      assert.equal(native.kind, "handled");
      assert.equal(native.exitCode, 0);
      assert.ok(native.stdout.includes(GATE_WARNING), native.stdout);
      assert.ok(native.stdout.includes("action: dispatch "), native.stdout);
      const hasAuto = args.includes("auto");
      const nativeRow = hasAuto
        ? (readFileSync(box.ledger, "utf8").trim().split("\n").at(-1) ?? "")
        : "";
      const nativeOut = hasAuto
        ? maskBoundAutoId(native.stdout, nativeRow)
        : { stdout: native.stdout };
      fixture((other) => {
        writeFileSync(other.env.assetsPath, HOST_ASSETS);
        const otherGates = `${realpathSync.native(other.ledger)}.gates.json`;
        writeFileSync(otherGates, OTHER_GATE_INDEX);
        makeUnusable(gatesLockPath(otherGates));
        const oracle = pythonSelect(
          { ...other, env: { ...other.env, env: t3Env(other.env.env) } },
          [...args],
        );
        assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
        const oracleRow = hasAuto
          ? (readFileSync(other.ledger, "utf8").trim().split("\n").at(-1) ?? "")
          : "";
        const oracleOut = hasAuto
          ? maskBoundAutoId(oracle.stdout, oracleRow)
          : { stdout: oracle.stdout };
        assert.equal(nativeOut.stdout, oracleOut.stdout);
        assert.equal(native.stderr, oracle.stderr);
        if ("row" in nativeOut && "row" in oracleOut)
          assert.deepEqual(nativeOut.row, oracleOut.row);
      });
    }));
}

for (const [label, args, expectLock] of [
  ["with --run-id auto acquires .reviews.lock.sqlite", [...REV_REF, "--run-id", "auto"], true],
  ["without --run-id does not create .reviews.lock.sqlite", REV_REF, false],
] as const) {
  await test(`F3: legacy same-repo cap refusal ${label}`, () =>
    fixture((box) => {
      writeFileSync(box.env.assetsPath, HOST_ASSETS);
      writeFileSync(box.ledger, legacyRounds("orchard", 3));
      const lockFile = reviewsLockPath(realpathSync.native(box.ledger));
      const native = guardDefer(["select", ...args], () =>
        runSelect([...args], { ...box.env, env: t3Env(box.env.env) }),
      );
      assert.equal(native.kind, "handled");
      assert.equal(native.exitCode, 3);
      assert.equal(existsSync(lockFile), expectLock);
      fixture((other) => {
        writeFileSync(other.env.assetsPath, HOST_ASSETS);
        writeFileSync(other.ledger, legacyRounds("orchard", 3));
        const oracle = pythonSelect(
          { ...other, env: { ...other.env, env: t3Env(other.env.env) } },
          [...args],
        );
        assert.equal(oracle.status, 3, oracle.stdout + oracle.stderr);
        assert.equal(native.stdout, oracle.stdout);
        assert.equal(native.stderr, oracle.stderr);
        assert.equal(existsSync(reviewsLockPath(realpathSync.native(other.ledger))), expectLock);
      });
    }));
}

await test("F3: legacy foreign-repo rounds without ref_identity do NOT trigger the cap", () =>
  fixture((box) => {
    writeFileSync(box.env.assetsPath, HOST_ASSETS);
    writeFileSync(box.ledger, legacyRounds("other-repo", 3));
    const before = readFileSync(box.ledger);
    const args = [...REV_REF, "--run-id", "auto"];
    const native = guardDefer(["select", ...args], () =>
      runSelect(args, {
        ...box.env,
        env: t3Env(box.env.env),
        selectHooks: { beforeLock: () => assert.fail("deferred foreign-repo check acquired lock") },
      }),
    );
    assert.deepEqual(native, { kind: "defer", reason: "other rows name the pull request" });
    assert.deepEqual(readFileSync(box.ledger), before);
    const oracle = pythonSelect({ ...box, env: { ...box.env, env: t3Env(box.env.env) } }, args);
    assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
    assert.ok(oracle.stdout.includes("action: dispatch reviewer "), oracle.stdout);
  }));

for (const [name, assets, reason] of [
  [
    "non-ttl selection preference still defers",
    HOST_ASSETS.replace(
      "selection: {receipt_ttl_hours: 876000}",
      "selection: {receipt_ttl_hours: 876000, tie_margin: 2}",
    ),
    "the assets file needs the full check",
  ],
  [
    "invalid harness alias key still defers",
    HOST_ASSETS.replace("claude-local:", '"bad key":'),
    "YAML needs Python",
  ],
] as const) {
  await test(`fail-closed: ${name}`, () =>
    fixture((box) => {
      writeFileSync(box.env.assetsPath, assets);
      const before = readFileSync(box.ledger);
      const native = guardDefer(["select", ...IMPL_REF], () =>
        runSelect([...IMPL_REF], {
          ...box.env,
          env: t3Env(box.env.env),
          selectHooks: { beforeLock: () => assert.fail("deferred select acquired a lock") },
        }),
      );
      assert.deepEqual(native, { kind: "defer", reason });
      assert.deepEqual(readFileSync(box.ledger), before);
    }));
}

function runReviewsLockRace(
  box: Parameters<Parameters<typeof fixture>[0]>[0],
  args: readonly string[],
  mutateUnderLock: () => void,
) {
  const lockPath = reviewsLockPath(realpathSync.native(box.ledger));
  const origExec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
    ?.value as DatabaseSync["exec"];
  const origLocation = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "location")
    ?.value as (() => string) | undefined;
  let mutated = false;
  let reloads = 0;
  DatabaseSync.prototype.exec = function (sql: string) {
    const res = origExec.call(this, sql);
    if (
      !mutated &&
      sql.trim().toUpperCase() === "BEGIN IMMEDIATE" &&
      origLocation?.call(this) === lockPath
    ) {
      mutated = true;
      mutateUnderLock();
    }
    return res;
  };
  try {
    const native = guardDefer(["select", ...args], () =>
      runSelect([...args], {
        ...box.env,
        env: t3Env(box.env.env),
        selectHooks: {
          onReload: () => {
            reloads++;
          },
        },
      }),
    );
    return { native, mutated, reloads };
  } finally {
    DatabaseSync.prototype.exec = origExec;
  }
}

const F6_BIG_PAD = `${JSON.stringify({ event: "usage", pad: "x".repeat(4 * 1024 * 1024 + 64) })}\n`;
const F6_ROUNDS = legacyRounds("orchard", 3);
const F6_CLEAN_BIG = `${JSON.stringify({ event: "usage", pad: "x".repeat(4 * 1024 * 1024 + 64 + F6_ROUNDS.length) })}\n`;

for (const spec of [
  {
    name: "unsupported checkout (symlinked .git/refs/remotes)",
    reason: "unsupported or changed Git checkout",
    setup: (box: Parameters<Parameters<typeof fixture>[0]>[0]) => {
      const arch = `${box.ledger}.archive-0000000000000001`;
      writeFileSync(arch, `${JSON.stringify({ event: "usage" })}\n`);
      const old = new Date(Date.now() - 10_000);
      utimesSync(arch, old, old);
      writeFileSync(box.ledger, F6_ROUNDS);
      const remotes = join(box.work, ".git", "refs", "remotes");
      mkdirSync(`${remotes}.real`);
      symlinkSync(`${remotes}.real`, remotes);
    },
    mutate: (box: Parameters<Parameters<typeof fixture>[0]>[0]) => writeFileSync(box.ledger, ""),
    expectedLedger: "",
  },
  {
    name: "ledger without final newline",
    reason: "the ledger lacks a final newline",
    setup: (box: Parameters<Parameters<typeof fixture>[0]>[0]) => {
      const arch = `${box.ledger}.archive-0000000000000001`;
      writeFileSync(arch, `${JSON.stringify({ event: "usage" })}\n`);
      const old = new Date(Date.now() - 10_000);
      utimesSync(arch, old, old);
      writeFileSync(box.ledger, F6_ROUNDS.trimEnd());
    },
    mutate: (box: Parameters<Parameters<typeof fixture>[0]>[0]) =>
      writeFileSync(box.ledger, JSON.stringify({ event: "usage" })),
    expectedLedger: JSON.stringify({ event: "usage" }),
  },
  {
    name: "racy >4 MiB archive",
    reason: undefined,
    setup: (box: Parameters<Parameters<typeof fixture>[0]>[0]) => {
      writeFileSync(`${box.ledger}.archive-0000000000000001`, F6_BIG_PAD + F6_ROUNDS);
      writeFileSync(box.ledger, "");
    },
    mutate: (box: Parameters<Parameters<typeof fixture>[0]>[0]) =>
      writeFileSync(`${box.ledger}.archive-0000000000000001`, F6_CLEAN_BIG),
    expectedLedger: "",
  },
] as const) {
  await test(`F6: ${spec.name} detects cap-clearing race under .reviews.lock.sqlite`, () =>
    fixture((box) => {
      writeFileSync(box.env.assetsPath, HOST_ASSETS);
      spec.setup(box);
      const args = [...REV_REF, "--run-id", "auto"];
      const { native, mutated, reloads } = runReviewsLockRace(box, args, () => spec.mutate(box));
      assert.equal(mutated, true, "cap-clearing race must run under .reviews.lock.sqlite");
      assert.equal(reloads, 1, "must reload after detecting ledger/archive mutation under lock");
      if (spec.reason === undefined) {
        assert.equal(native.kind, "handled", JSON.stringify(native));
        assert.equal(native.exitCode, 0);
        assert.ok(native.stdout.includes("action: dispatch reviewer "), native.stdout);
        assert.equal(readFileSync(box.ledger, "utf8").split('"event":"select-receipt"').length, 2);
      } else {
        assert.deepEqual(native, { kind: "defer", reason: spec.reason });
        assert.equal(readFileSync(box.ledger, "utf8"), spec.expectedLedger);
      }
      assert.equal(existsSync(join(box.root, "home", "cache")), false);
      const oracle = pythonSelect({ ...box, env: { ...box.env, env: t3Env(box.env.env) } }, args);
      assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
      assert.ok(oracle.stdout.includes("action: dispatch reviewer "), oracle.stdout);
    }));
}

for (const section of ["include", 'includeIf "gitdir:**/work/.git"']) {
  await test(`F7: ${section} changes the repo behind a local ref under .reviews.lock.sqlite`, () =>
    fixture((box, cache) => {
      rmSync(join(box.work, "AGENTS.md"));
      const config = join(box.work, ".git", "config");
      const extra = join(box.root, "extra");
      const setRemote = (repo: string) =>
        writeFileSync(extra, `[remote "origin"]\n\turl = https://github.com/acme/${repo}.git\n`);
      setRemote("orchard");
      appendFileSync(config, `\n[${section}]\n\tpath = ../../extra\n`);
      const rounds = legacyRounds("orchard", 3);
      writeFileSync(box.ledger, rounds);
      const cacheBefore = readFileSync(cache);
      const args = [...REV_REF, "--run-id", "auto"];
      const { native, mutated, reloads } = runReviewsLockRace(box, args, () =>
        setRemote("another"),
      );
      assert.equal(mutated, true, "cap-clearing race must run under .reviews.lock.sqlite");
      assert.equal(native.kind, "defer", JSON.stringify(native));
      assert.equal(reloads, 1);
      assert.equal(readFileSync(box.ledger, "utf8"), rounds);
      assert.deepEqual(readFileSync(cache), cacheBefore);
      assert.equal(existsSync(join(box.root, "home", "cache")), false);
      const oracle = pythonSelect({ ...box, env: { ...box.env, env: t3Env(box.env.env) } }, args);
      assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
      assert.ok(oracle.stdout.includes("action: dispatch reviewer "), oracle.stdout);
    }));
}
