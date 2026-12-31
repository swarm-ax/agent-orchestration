import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLedgerMutation } from "../commands/ledger/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { tree } from "../slice-router/host-shape/tree.ts";
import { runLedgerCommand } from "./entry.ts";

const IDEM_KEY = pythonRegex(String.raw`^[0-9a-f]{32}\Z`);

// Differential parity for `report`: the port runs in a child that has its own environment and is
// handed the caller's, and must answer as orch.py does under the caller's.
const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const mutation = new URL("../commands/ledger/entry.ts", import.meta.url).href;
const DRIVER = `import { runLedgerMutation } from ${JSON.stringify(mutation)};
const env = { ...process.env, ...JSON.parse(process.argv[1]) };
const inputs = { cwd: process.cwd(), assetsPath: env.AGENT_ORCHESTRATION_ASSETS, env, skillVersion: "0.0.0" };
process.stdout.write(JSON.stringify(runLedgerMutation("report", process.argv.slice(2), inputs)));`;
const ROWS =
  '{"event":"report","repo":"else","ref":"e1"}\n{"event":"select","repo":"proj","ref":"e1"}\n';
/** A caller whose Git reports another repository, on another host and in another time zone. */
const CALLER = {
  AO_HOST_ID: "caller-host",
  TZ: "XST5:30",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "remote.origin.url",
  GIT_CONFIG_VALUE_0: "git@github.com:o/caller.git",
};

type Box = { dir: string; work: string; ledger: string; env: Record<string, string> };
type Run = { status: string; exitCode: number; stdout: string; stderr: string; reason?: string };

function sandbox(ledger?: string, files: Record<string, string> = {}): Box {
  const dir = mkdtempSync(join(tmpdir(), "report-port-"));
  const home = join(dir, "home");
  const work = join(dir, "work");
  mkdirSync(home);
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "process-host",
    TZ: "UTC",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "git@github.com:o/proj.git"],
  ])
    spawnSync("git", args, { cwd: work, env });
  for (const [name, body] of Object.entries(files)) {
    const target = join(work, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, body);
  }
  if (ledger !== undefined) writeFileSync(join(home, "ledger.jsonl"), ledger);
  return { dir, work, ledger: join(home, "ledger.jsonl"), env };
}

function inSandbox(run: (box: Box) => void, ledger?: string, files?: Record<string, string>): void {
  const box = sandbox(ledger, files);
  try {
    run(box);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
}

function port(box: Box, event: string, kind: string, caller: Record<string, string> = {}): Run {
  const argv = [JSON.stringify(caller), "--event", event, "--kind", kind];
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", DRIVER, "--", ...argv], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
  });
  return JSON.parse(run.stdout) as Run;
}

function python(box: Box, event: string, kind: string, caller: Record<string, string> = {}) {
  const run = spawnSync("python3", ["-I", orch, "report", "--event", event, "--kind", kind], {
    cwd: box.work,
    env: { ...box.env, ...caller },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return run;
}

const bytes = (box: Box): string | null =>
  existsSync(box.ledger) ? readFileSync(box.ledger, "utf8") : null;

function lastRow(box: Box): Record<string, unknown> {
  const lines = (bytes(box) ?? "").trimEnd().split("\n");
  return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const { ts: _ts, idempotency_key: _key, skill_version: _ver, ...rest } = row;
  assert.equal(typeof row.ts, "string");
  assert.match(String(row.idempotency_key), IDEM_KEY);
  return rest;
}

/** The port defers and the ledger keeps its bytes, timestamps included. */
function defers(box: Box, event: string, kind: string, caller?: Record<string, string>): void {
  const before = bytes(box);
  const actual = port(box, event, kind, caller);
  assert.equal(actual.status, "defer", JSON.stringify(actual));
  assert.equal(bytes(box), before);
}

await test("a zone the engine cannot stamp exactly defers before any lock or write", () => {
  inSandbox((box) => {
    const redefined = join(box.dir, "zones");
    mkdirSync(redefined);
    for (const name of ["UTC", "Universal"])
      cpSync("/usr/share/zoneinfo/Asia/Kolkata", join(redefined, name), { dereference: true });
    const zones = [
      // An offset of a day or more, where Python raises.
      ...["GMT+24", "GMT-24", "GMT+25", "GMT-99"].map((TZ) => ({ TZ })),
      // `TZDIR` can give the names that mean UTC another offset.
      ...["UTC", ""].map((TZ) => ({ TZ, TZDIR: redefined })),
      // DST without rules follows the host's `posixrules`.
      ...["CET-1CEST", "CET-1CEST-3", "<-03>3<-02>", "CET-1CEST,"].map((TZ) => ({ TZ })),
      { TZ: "EST5EDT", TZDIR: join(box.dir, "no-zones") },
      // Forms only `date` would answer, and it ignores `TZDIR`.
      { TZ: ":UTC" },
    ];
    for (const zone of zones) {
      const actual = port(box, "e-tz", "update", zone);
      assert.equal(actual.status, "defer", `${JSON.stringify(zone)} ${JSON.stringify(actual)}`);
      assert.equal(actual.reason, "the time zone needs Python", JSON.stringify(zone));
      assert.equal(bytes(box), null);
      assert.equal(existsSync(`${box.ledger}.reports.lock`), false);
      assert.equal(existsSync(`${box.ledger}.write.lock.sqlite`), false);
    }
  });
});

/** The port answers as Python does for a recorded event, and leaves the ledger as it is. */
function answers(box: Box, event: string, kind: string, caller?: Record<string, string>): void {
  const before = bytes(box);
  const actual = port(box, event, kind, caller);
  assert.equal(actual.status, "handled", JSON.stringify(actual));
  assert.equal(bytes(box), before);
  const expected = python(box, event, kind, caller);
  assert.deepEqual(
    [actual.exitCode, actual.stdout, actual.stderr],
    [expected.status, expected.stdout, expected.stderr],
  );
}

/** The port appends a new event matching Python's stdout/stderr/exit and ledger row shape. */
function appendsLikePython(
  event: string,
  kind: string,
  ledger?: string,
  files?: Record<string, string>,
): void {
  let actual!: Run;
  let actualRow!: Record<string, unknown>;
  inSandbox(
    (box) => {
      actual = port(box, event, kind);
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      actualRow = lastRow(box);
      assert.ok(existsSync(`${box.ledger}.reports.lock`), "creates .reports.lock");
      assert.ok(existsSync(`${box.ledger}.write.lock.sqlite`), "uses .write.lock.sqlite");
    },
    ledger,
    files,
  );
  inSandbox(
    (box) => {
      const expected = python(box, event, kind);
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
      );
      assert.deepEqual(normalizeRow(actualRow), normalizeRow(lastRow(box)));
    },
    ledger,
    files,
  );
}

for (const kind of ["update", "ack", "resource-release", "no-reply"]) {
  await test(`a new ${kind} event appends matching Python`, () => {
    appendsLikePython("e1", kind);
    appendsLikePython("e1", kind, ROWS);
  });
  await test(`a recorded ${kind} event answers like Python`, () => {
    inSandbox((box) => {
      python(box, "e1", kind);
      answers(box, "e1", kind);
    });
  });
}

await test("policy Owner-language and Report-acks match Python formatting", () => {
  const policy = {
    "AGENTS.md": "## Orchestration\n- Owner-language: fr-CA\n- Report-acks: true\n",
  };
  const assets = "preferences: {owner_language: invalid, report_acks: false}\n";
  for (const kind of ["update", "ack", "resource-release", "no-reply"]) {
    let actual!: Run;
    let actualRow!: Record<string, unknown>;
    inSandbox(
      (box) => {
        writeFileSync(box.env.AGENT_ORCHESTRATION_ASSETS ?? "", assets);
        actual = port(box, "e-pol", kind);
        assert.equal(actual.status, "handled", JSON.stringify(actual));
        actualRow = lastRow(box);
      },
      undefined,
      policy,
    );
    inSandbox(
      (box) => {
        writeFileSync(box.env.AGENT_ORCHESTRATION_ASSETS ?? "", assets);
        const expected = python(box, "e-pol", kind);
        assert.deepEqual(
          [actual.exitCode, actual.stdout, actual.stderr],
          [expected.status, expected.stdout, expected.stderr],
        );
        assert.deepEqual(normalizeRow(actualRow), normalizeRow(lastRow(box)));
      },
      undefined,
      policy,
    );
  }
});

await test("the caller's Git decides the repository", () => {
  inSandbox((box) => {
    python(box, "e1", "update", CALLER);
    assert.ok((bytes(box) ?? "").includes('"repo":"caller"'));
    answers(box, "e1", "update", CALLER);
  });
  // Recorded under the process's repository only: the caller's repository gets its own row.
  inSandbox((box) => {
    python(box, "e1", "update");
    const actual = port(box, "e1", "update", CALLER);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(lastRow(box).repo, "caller");
  });
});

await test("a row carries the caller's host and clock, never the engine's", () => {
  inSandbox((box) => {
    const actual = port(box, "e2", "update", CALLER);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(lastRow(box).host_id, "caller-host");
    assert.equal(String(lastRow(box).ts).slice(19), "-05:30");
  });
  inSandbox((box) => {
    python(box, "e1", "ack", { TZ: "XST5:30" });
    answers(box, "e1", "ack", { TZ: "XST5:30" });
  });
});

await test("a subdirectory answers for its checkout, relative Git selectors defer", () => {
  inSandbox((box) => {
    python(box, "e1", "update");
    const sub = { ...box, work: join(box.work, "sub") };
    mkdirSync(sub.work);
    answers(sub, "e1", "update");
    const selectors = { GIT_DIR: "../.git", GIT_WORK_TREE: ".." };
    defers(sub, "e1", "update", selectors);
    // Python resolves another repository from the root: the event is new there.
    assert.ok(python(sub, "e1", "update", selectors).stdout.includes("report once"));
  });
});

await test("an unsafe report compatibility lock fails closed with zero writes", () => {
  const replace: Array<{
    name: string;
    put: (lock: string) => void;
    restore?: (lock: string) => void;
  }> = [
    { name: "directory", put: (lock) => mkdirSync(lock) },
    { name: "symlink", put: (lock) => symlinkSync("missing/target", lock) },
    {
      name: "unwritable",
      put: (lock) => {
        writeFileSync(lock, "");
        chmodSync(lock, 0o444);
      },
      restore: (lock) => chmodSync(lock, 0o644),
    },
  ];
  for (const { name, put, restore } of replace)
    inSandbox((box) => {
      python(box, "e1", "update");
      const lock = `${box.ledger}.reports.lock`;
      rmSync(lock);
      put(lock);
      try {
        const before = tree(box.dir);
        const actual = port(box, "e2", "update", { AO_ALLOW_PYTHON: "0" });
        assert.deepEqual(actual, {
          status: "handled",
          exitCode: 1,
          stdout:
            "error: the report lock is unsafe or not writable\naction: restore ledger access to record this reporting event\n",
          stderr: "",
        });
        assert.deepEqual(tree(box.dir), before);
        if (name !== "directory") return;
        const refused = spawnSync(
          "python3",
          ["-I", orch, "report", "--event", "e1", "--kind", "ack"],
          {
            cwd: box.work,
            env: box.env,
            encoding: "utf8",
          },
        );
        assert.equal(refused.status, 1);
        assert.ok(refused.stdout.includes("restore ledger access"), refused.stdout);
      } finally {
        restore?.(lock);
      }
    });
});

const RECORDED = '{"event":"report","repo":"proj","ref":"e1"}\n';
const POLICY = { "AGENTS.md": "## Orchestration\n- Report-acks: true\n" };
const deferred: Array<[string, string, string, Record<string, string>]> = [
  ["forge-like event", "pr-12", RECORDED, {}],
  ["malformed row", "e1", `bad\n${RECORDED}`, {}],
  ["torn last row", "e1", `${RECORDED}{"eve`, {}],
];
for (const [name, event, ledger, files] of deferred) {
  await test(`defers without writing: ${name}`, () => {
    inSandbox((box) => defers(box, event, "ack"), ledger, files);
  });
}

await test("repository policy without assets answers natively like Python", () => {
  inSandbox(
    (box) => {
      const actual = port(box, "e1", "ack");
      const expected = python(box, "e1", "ack");
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.deepEqual(
        [actual.exitCode, actual.stdout, actual.stderr],
        [expected.status, expected.stdout, expected.stderr],
      );
    },
    RECORDED,
    POLICY,
  );
});

await test("missing caller environment fails before any report file is created", () => {
  inSandbox((box) => {
    const before = tree(box.dir);
    const actual = runLedgerCommand("report", ["--event", "e1", "--kind", "ack"], {
      cwd: box.work,
      assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS ?? "",
    });
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: 1,
      stdout:
        "error: the caller environment is unavailable\naction: rerun report from the reporting checkout\n",
      stderr: "",
    });
    assert.deepEqual(tree(box.dir), before);
  }, RECORDED);
});

/** Modes and names under `dir`, so both sides are held to what they create. */
const stateFiles = (state: string): string[] => {
  const dir = join(state, "agent-orchestration");
  if (!existsSync(dir)) return [];
  return [dir, ...readdirSync(dir).map((name) => join(dir, name))]
    .map((path) => `${(lstatSync(path).mode & 0o777).toString(8)} ${path.slice(state.length)}`)
    .sort();
};

/** One `report` on a host with no `AO_HOST_ID`, its state under `<box>/<name>`. */
function withoutHostId(box: Box, name: string, event: string, side: "port" | "python") {
  const state = join(box.dir, name);
  mkdirSync(state, { recursive: true });
  const env: Record<string, string> = { ...box.env, XDG_STATE_HOME: state };
  delete env.AO_HOST_ID;
  // The in-process port defers a caller whose TZ is not this process's.
  delete env.TZ;
  if (process.env.TZ !== undefined) env.TZ = process.env.TZ;
  if (side === "python") {
    const { status, stdout, stderr } = python({ ...box, env }, event, "ack");
    return { state, answer: [status, stdout, stderr] };
  }
  const run = runLedgerMutation("report", ["--event", event, "--kind", "ack"], {
    cwd: box.work,
    assetsPath: env.AGENT_ORCHESTRATION_ASSETS ?? "",
    env,
    skillVersion: "0.0.0",
  });
  assert.equal(run.status, "handled", JSON.stringify(run));
  const handled = run as Run;
  return { state, answer: [handled.exitCode, handled.stdout, handled.stderr] };
}

const HOST_ID = pythonRegex(String.raw`^[0-9a-f]{32}\n\Z`);

await test("a first report creates the absent host id as Python does", () => {
  const sides = (["port", "python"] as const).map((side) => {
    let seen: unknown;
    inSandbox((box) => {
      const { state, answer } = withoutHostId(box, "state", "e1", side);
      const host = readFileSync(join(state, "agent-orchestration", "host-id"), "utf8");
      assert.match(host, HOST_ID);
      assert.equal(lastRow(box).host_id, host.trim());
      seen = { answer, files: stateFiles(state), row: normalizeRow(lastRow(box)) };
    });
    return seen;
  });
  // Each side draws its own host id.
  const [ported, reference] = sides as { row: Record<string, unknown> }[];
  delete ported?.row.host_id;
  delete reference?.row.host_id;
  assert.deepEqual(ported, reference);
});

await test("a duplicate with an absent host id answers like Python and creates none", () => {
  for (const side of ["port", "python"] as const) {
    inSandbox((box) => {
      const before = bytes(box);
      const { state, answer } = withoutHostId(box, "state", "e1", side);
      assert.deepEqual(answer, [0, "action: none\n", ""]);
      assert.equal(bytes(box), before);
      assert.equal(existsSync(join(state, "agent-orchestration", "host-id")), false);
    }, RECORDED);
  }
});

const HOLD_SQLITE_LOCK = `import os, sqlite3, sys, time
db_path, ready, go = sys.argv[1], sys.argv[2], sys.argv[3]
conn = sqlite3.connect(db_path, isolation_level=None)
conn.execute("CREATE TABLE IF NOT EXISTS guard (id INTEGER PRIMARY KEY CHECK (id = 1))")
conn.execute("INSERT OR IGNORE INTO guard (id) VALUES (1)")
conn.execute("PRAGMA user_version = 1")
os.chmod(db_path, 0o600)
conn.execute("BEGIN IMMEDIATE")
open(ready, "w").close()
deadline = time.monotonic() + 5.0
while not os.path.exists(go) and time.monotonic() < deadline:
    time.sleep(0.01)
conn.execute("COMMIT")
conn.close()
`;

for (const [name, initial] of [
  ["R2: host-id removed while waiting for SQLite write lock defers without recreating it", true],
  ["an empty host-id created while waiting for SQLite write lock defers before the ledger", false],
] as const) {
  await test(name, async () => {
    const box = sandbox();
    try {
      const state = join(box.dir, "state");
      const hostDir = join(state, "agent-orchestration");
      const hostIdFile = join(hostDir, "host-id");
      mkdirSync(hostDir, { recursive: true });
      if (initial) writeFileSync(hostIdFile, "initial-host-id\n");

      const ready = join(box.dir, "lock-ready");
      const go = join(box.dir, "lock-go");
      const holder = spawn(
        "python3",
        ["-I", "-c", HOLD_SQLITE_LOCK, `${box.ledger}.write.lock.sqlite`, ready, go],
        { cwd: box.work, env: box.env },
      );
      const holderDone = new Promise<number | null>((resolve, reject) => {
        holder.once("error", reject);
        holder.once("close", resolve);
      });
      await waitForFile(ready);

      const { AO_HOST_ID: _drop, TZ: _tz, ...baseEnv } = box.env;
      const childEnv: Record<string, string> = {
        ...baseEnv,
        XDG_STATE_HOME: state,
        ...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}),
      };
      const driver = `import { runLedgerMutation } from ${JSON.stringify(mutation)};
const inputs = { cwd: process.cwd(), assetsPath: process.env.AGENT_ORCHESTRATION_ASSETS, env: process.env, skillVersion: "0.0.0" };
process.stdout.write("PRE_LOCK\\n");
process.stdout.write(JSON.stringify(runLedgerMutation("report", process.argv.slice(1), inputs)));`;
      const tsProc = spawn(
        process.execPath,
        ["--input-type=module", "-e", driver, "--", "--event", "e-wait", "--kind", "ack"],
        { cwd: box.work, env: childEnv },
      );
      let tsOut = "";
      let tsErr = "";
      let preLockResolve!: () => void;
      let preLockReject!: (error: Error) => void;
      let preLockDone = false;
      const preLock = new Promise<void>((resolve, reject) => {
        preLockResolve = () => {
          if (!preLockDone) {
            preLockDone = true;
            clearTimeout(preLockTimer);
            resolve();
          }
        };
        preLockReject = (error) => {
          if (!preLockDone) {
            preLockDone = true;
            clearTimeout(preLockTimer);
            reject(error);
          }
        };
      });
      const preLockTimer = setTimeout(
        () => preLockReject(new Error(`PRE_LOCK timeout: ${tsErr}`)),
        5000,
      );
      tsProc.stdout.on("data", (chunk: Buffer) => {
        tsOut += chunk.toString("utf8");
        if (tsOut.includes("PRE_LOCK\n")) preLockResolve();
      });
      tsProc.stderr.on("data", (chunk: Buffer) => {
        tsErr += chunk.toString("utf8");
      });
      const tsDone = new Promise<number | null>((resolve, reject) => {
        tsProc.once("error", (error) => {
          preLockReject(error);
          reject(error);
        });
        tsProc.once("close", (code) => {
          preLockReject(new Error(`child exited before PRE_LOCK (${code}): ${tsErr}`));
          resolve(code);
        });
      });

      try {
        await preLock;
        // Give TS time to read the existing host-id and block on SQLITE_BUSY.
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (initial) rmSync(hostIdFile);
        else writeFileSync(hostIdFile, "");
      } finally {
        writeFileSync(go, "");
      }

      assert.equal(await holderDone, 0);
      assert.equal(await tsDone, 0, tsErr);
      const jsonOut = tsOut.replace("PRE_LOCK\n", "");
      const actual = JSON.parse(jsonOut) as Run;
      assert.equal(actual.status, "defer", jsonOut);
      assert.equal(actual.reason, "host id needs Python");
      assert.equal(existsSync(hostIdFile), !initial, "must not recreate host-id");
      assert.equal(existsSync(`${hostIdFile}.lock`), false, "must not create host-id.lock");
      assert.equal(
        existsSync(`${box.ledger}.reports.lock`),
        false,
        "must not create .reports.lock",
      );
      assert.equal(bytes(box), null, "must not write ledger");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}

/** Appends once in each implementation; output and row must match. */
function overlayMatches(assets: string, caller: Record<string, string>, stdout?: string): void {
  let actual!: Run;
  let actualRow!: Record<string, unknown>;
  const seed = (box: Box) => writeFileSync(box.env.AGENT_ORCHESTRATION_ASSETS ?? "", assets);
  inSandbox((box) => {
    seed(box);
    actual = port(box, "e-ov", "ack", caller);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    actualRow = lastRow(box);
  });
  inSandbox((box) => {
    seed(box);
    const expected = python(box, "e-ov", "ack", caller);
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    if (stdout !== undefined) assert.equal(expected.stdout.trim(), stdout);
    assert.deepEqual(normalizeRow(actualRow), normalizeRow(lastRow(box)));
  });
}

const overlayOf = (name: string, ...preferences: string[]): string =>
  [
    "harnesses:",
    `  ${name}:`,
    "    preferences:",
    ...preferences.map((l) => `      ${l}`),
    "",
  ].join("\n");
const T3 = { T3CODE_THREAD_ID: "thread-1" };

await test("the calling harness's overlay sets report_acks and owner_language", () => {
  overlayMatches(
    overlayOf("t3", "report_acks: true", "owner_language: es"),
    T3,
    "action: report once in es",
  );
});

await test("another harness's overlay, an empty and a malformed section change nothing", () => {
  overlayMatches(overlayOf("codex", "report_acks: true"), T3, "action: none");
  overlayMatches("harnesses: {}\n", T3, "action: none");
  overlayMatches("harnesses: 5\n", T3, "action: none");
  overlayMatches("harnesses: {t3: 5}\n", T3, "action: none");
});

await test("an overlay aliases the repository; rotation stays with the unscoped file", () => {
  overlayMatches(overlayOf("t3", "ledger: {repo_aliases: {proj: orchard}, rotate_bytes: 1}"), T3);
});

await test("empty values in an overlay's deciding fields answer as Python does", () => {
  for (const value of ["null", "0", "0.0", '""', "[]", "{}", "false"]) {
    const base = "preferences: {report_acks: true, owner_language: es}\n";
    for (const field of ["report_acks", "owner_language", "ledger"])
      overlayMatches(base + overlayOf("t3", `${field}: ${value}`), T3);
    overlayMatches(`${base}harnesses: ${value}\n`, T3);
    overlayMatches(`${base}harnesses: {t3: ${value}}\n`, T3);
    overlayMatches(`${base}harnesses: {t3: {preferences: ${value}}}\n`, T3);
  }
});

/** The row's `ts` is the caller's wall clock and offset, as Python writes it. */
function stampsLikePython(zone: Record<string, string>): void {
  let actual!: Record<string, unknown>;
  inSandbox((box) => {
    const run = port(box, "e-tz", "update", zone);
    assert.equal(run.status, "handled", JSON.stringify(run));
    actual = lastRow(box);
  });
  inSandbox((box) => {
    python(box, "e-tz", "update", zone);
    const expected = lastRow(box);
    const [a, b] = [String(actual.ts), String(expected.ts)];
    assert.equal(a.slice(19), b.slice(19), `${a} ${b}`);
    assert.ok(Math.abs(Date.parse(a) - Date.parse(b)) < 60_000, `${a} ${b}`);
    assert.deepEqual(normalizeRow(actual), normalizeRow(expected));
  });
}

await test("a new event is stamped in the caller's zone", () => {
  for (const TZ of ["XST5:30", "America/Bogota", "Asia/Kathmandu", "", "Not/AZone"])
    stampsLikePython({ TZ });
});

await test("an offset with seconds defers without a row or a lock", () => {
  inSandbox((box) => {
    defers(box, "e-tz", "update", { TZ: "XST5:30:15" });
    assert.equal(bytes(box), null);
    assert.equal(existsSync(`${box.ledger}.reports.lock`), false);
    assert.equal(existsSync(`${box.ledger}.write.lock.sqlite`), false);
  });
});

const PAUSE_REPORT = `import os, sys, time
sys.path.insert(0, os.path.dirname(sys.argv[1]))
import orch_core as core
mode, ready, go = sys.argv[2], sys.argv[3], sys.argv[4]
def pause():
    open(ready, "w").close()
    deadline = time.monotonic() + 5.0
    while not os.path.exists(go) and time.monotonic() < deadline:
        time.sleep(0.01)
if mode == "after-scan":
    real_append = core._append_ledger
    def paused_append(*args, **kwargs):
        pause()
        return real_append(*args, **kwargs)
    core._append_ledger = paused_append
else:
    real_record = core._ledger_writes().record_report
    def paused_record(path, entry, item_hint, refresh_key, enabled, *, lock, entries, append):
        def paused_entries(*args, **kwargs):
            pause()
            return entries(*args, **kwargs)
        return real_record(path, entry, item_hint, refresh_key, enabled, lock=lock, entries=paused_entries, append=append)
    core._ledger_writes().record_report = paused_record
sys.exit(core.main(sys.argv[5:]))
`;

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!existsSync(path) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(existsSync(path), `timed out waiting for ${path}`);
}

async function runReportRace(mode: "after-scan" | "before-scan"): Promise<void> {
  const box = sandbox();
  try {
    const ready = join(box.dir, "ready");
    const go = join(box.dir, "go");
    const py = spawn(
      "python3",
      [
        "-I",
        "-c",
        PAUSE_REPORT,
        orch,
        mode,
        ready,
        go,
        "report",
        "--event",
        "ev-1",
        "--kind",
        "update",
      ],
      { cwd: box.work, env: box.env },
    );
    let pyOut = "";
    let pyErr = "";
    py.stdout.on("data", (chunk: Buffer) => {
      pyOut += chunk.toString("utf8");
    });
    py.stderr.on("data", (chunk: Buffer) => {
      pyErr += chunk.toString("utf8");
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      py.once("error", reject);
      py.once("close", resolve);
    });
    await waitForFile(ready);
    const ts = port(box, "ev-1", "update");
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 0, ts.stdout + ts.stderr);
    writeFileSync(go, "");
    const pyCode = await exited;
    assert.equal(pyCode, 0, pyOut + pyErr);
    const rows = (bytes(box) ?? "").trimEnd().split("\n").filter(Boolean);
    assert.equal(rows.length, 1, `expected 1 ledger row, got ${rows.length}: ${bytes(box)}`);
    const outputs = [ts.stdout, pyOut];
    assert.equal(
      outputs.filter((out) => out.includes("report once")).length,
      1,
      `expected 1 report once, got: ${JSON.stringify(outputs)}`,
    );
    assert.equal(
      outputs.filter((out) => out.includes("action: none")).length,
      1,
      `expected 1 action: none, got: ${JSON.stringify(outputs)}`,
    );
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
}

await test("race: paused Python after scan + TS on ev-1 writes one row", async () => {
  await runReportRace("after-scan");
});

await test("race: TS + Python before scan on ev-1 writes one row", async () => {
  await runReportRace("before-scan");
});
