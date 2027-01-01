// Case table for upstream routing across numbered archives.
// Active or archived start + current filing: approval hold or first recorded issue, no writes.
// A matching close clears the current start. A filing with the same ref replaces it even when
// issue is empty. Empty released values keep a filing active. Empty recorded issues are skipped.
// Rotation, removal or replacement before the lock: decide from the resulting segments.
// Missing/empty lock + a local answer: initialize the same lock as Python and decide under it.
// Unsupported JSON/layout/config or a forge call detected during preflight: defer without writes.
// Unsupported input that arrives at the lock: return the retry refusal after lock creation.
// Flags can refuse before touching the ledger. No native route invokes gh.

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import {
  BOUND,
  build,
  c,
  filing,
  later,
  OWNED,
  register,
  rows,
  seedRetroLock,
  snapshot,
  start,
  timed,
  TRACKER,
} from "./harness.process.test.ts";

const ACTIVE = "ledger.jsonl";
const ARCHIVE = ACTIVE + ".archive-0000000000000001";
const NEXT = ACTIVE + ".archive-0000000000000002";
const LOCK = ACTIVE + ".retro.lock.sqlite";
const recorded = (extra: object = {}) => ({
  event: "retro-upstream",
  ref: TRACKER,
  issue: OWNED,
  ...extra,
});
const archived = (archive: string, ledger?: string) => ({
  home: { [ARCHIVE]: archive },
  ...(ledger === undefined ? {} : { ledger }),
});

await register([
  c("upstream approval from the archive alone", timed(), archived(BOUND)),
  c("upstream crosses two archives and the active ledger", timed(), {
    ...archived(rows(start()), rows(recorded({ issue: OWNED + "2" }))),
    home: { [ARCHIVE]: rows(start()), [NEXT]: rows(filing(), recorded()) },
  }),
  c(
    "upstream reads a segment larger than 1 MiB",
    timed(),
    archived(rows({ event: "note", text: "x".repeat(1 << 20) }) + BOUND),
  ),
  c(
    "upstream uses the latest filing across segments",
    timed(),
    archived(BOUND, rows(filing({ released: [0] }))),
  ),
  c("upstream creates a missing lock for a local answer", timed(), { ledger: BOUND }),
  c("upstream initializes a private empty lock for a local answer", timed(), {
    ledger: BOUND,
    home: { [LOCK]: "" },
    umask: 0o077,
  }),
  c(
    "upstream would call GitHub and leaves a missing lock absent",
    timed("--upstream-issue", OWNED),
    {
      ledger: BOUND,
      assetsEnv: "cfg/assets.yaml",
      ...later,
    },
  ),
  c(
    "upstream leaves a tracking alias pointing to the request repo to Python",
    timed().map((arg) => (arg === "demo-app" ? "canonical" : arg)),
    {
      ...archived(""),
      home: {
        [ARCHIVE]: rows(start({ repo: "canonical" }), filing({ repo: "canonical" })),
        "assets.yaml": "preferences:\n  ledger:\n    repo_aliases:\n      demo-app: canonical\n",
      },
      ...later,
    },
  ),
  ...[
    ["empty active harness overlay", "harnesses:\n  t3: {}\n"],
    [
      "active harness priority overlay",
      "harnesses:\n  t3:\n    preferences:\n      priority: {enabled: true}\n",
    ],
  ].map(([name, yaml]) =>
    c(`upstream with ${name}`, timed(), {
      ...archived(BOUND),
      home: { [ARCHIVE]: BOUND, "assets.yaml": yaml ?? "" },
      env: { T3CODE_THREAD_ID: "test-thread" },
    }),
  ),
  c(
    "upstream defers an active harness ledger alias",
    timed().map((arg) => (arg === "demo-app" ? "canonical" : arg)),
    {
      home: {
        [ARCHIVE]: rows(start({ repo: "canonical" }), filing({ repo: "canonical" })),
        "assets.yaml":
          "harnesses: {t3: {preferences: {ledger: {repo_aliases: {demo-app: canonical}}}}}\n",
      },
      env: { T3CODE_THREAD_ID: "test-thread" },
      ...later,
      deferReason: "assets may alias this repo",
    },
  ),
  ...[
    ["for another repo", "legacy: canonical"],
    ["that renames nothing in the ledger", "pear: apple"],
  ].map(([name, alias]) =>
    c(`upstream answers beside an active overlay alias ${name}`, timed(), {
      ledger: BOUND,
      home: {
        "assets.yaml": `harnesses: {t3: {preferences: {ledger: {repo_aliases: {${alias}}}}}}\n`,
      },
      env: { T3CODE_THREAD_ID: "test-thread" },
    }),
  ),
  c("upstream leaves an overlay alias of the tracking repo to Python", timed(), {
    home: {
      [ARCHIVE]: BOUND,
      "assets.yaml": "harnesses: {t3: {preferences: {ledger: {repo_aliases: {Demo-App: pear}}}}}\n",
    },
    env: { T3CODE_THREAD_ID: "test-thread" },
    ...later,
    deferReason: "assets may alias this repo",
  }),
  c("upstream ignores valid harness provider and adapter metadata", timed(), {
    home: {
      [ARCHIVE]: BOUND,
      "assets.yaml":
        "providers: [{id: sample}]\nharnesses: {t3: {providers: {sample: {service_tier: default}}, adapters: {dispatch: t3}, routines: {tick: {interval_minutes: 5}}}}\n",
    },
    env: { T3CODE_THREAD_ID: "test-thread" },
  }),
  c("upstream leaves a malformed active overlay to Python", timed(), {
    home: { [ARCHIVE]: BOUND, "assets.yaml": "harnesses: {t3: {unknown: 1}}\n" },
    env: { T3CODE_THREAD_ID: "test-thread" },
    ...later,
  }),
  c("upstream refuses signature inside a checkout", timed("--signature", "gate:retro:reason"), {
    prepare: (box) =>
      assert.equal(spawnSync("git", ["init", "-q", box.work], { env: box.env }).status, 0),
  }),
  c(
    "upstream refuses signature with valid retro preferences",
    timed("--signature", "gate:retro:reason"),
    {
      home: { "assets.yaml": "preferences: {retro: {min_gap_hours: 1}}\n" },
    },
  ),
  ...["NaN", "Infinity", "-Infinity", "1e999"].map((token) =>
    c(`upstream defers ${token} in an archived row`, timed(), {
      ...archived(BOUND + `{"event":"note","weight":${token}}\n`),
      ...later,
    }),
  ),
  ...["[]", "{}", '""', "0", "0.0", "null"].flatMap((token) => {
    const withValue = (row: object, key: string) =>
      JSON.stringify({ ...row, [key]: "__value__" }).replace('"__value__"', token) + "\n";
    const end = { event: "retro", repo: "demo-app", phase: "end", claim: "c1" };
    const cells = [
      ...["event", "repo", "phase", "claim", "ts"].map((key) => [
        `start.${key}`,
        withValue(start(), key) + rows(filing()),
        "",
      ]),
      ...["event", "repo", "phase", "claim", "deferred", "ts"].map((key) => [
        `close.${key}`,
        BOUND,
        withValue(end, key),
      ]),
      ...["event", "repo", "ref", "claim", "issue", "released", "signature"].map((key) => [
        `filing.${key}`,
        BOUND,
        withValue(filing(), key),
      ]),
      ...["event", "ref", "issue"].map((key) => [
        `recorded.${key}`,
        BOUND + withValue(recorded(), key),
        rows(recorded()),
      ]),
      [
        "friction.signature",
        BOUND,
        withValue({ event: "friction", repo: "demo-app", severity: "P0" }, "signature"),
      ],
    ];
    return [
      ...cells.map(([field, before = "", after = ""]) =>
        c(`upstream archived ${field} set to ${token}`, timed(), archived(before, after)),
      ),
      c(`upstream leaves YAML upstream_auto=${token} to Python`, timed(), {
        ...archived(BOUND),
        home: {
          [ARCHIVE]: BOUND,
          "assets.yaml": `preferences:\n  retro:\n    upstream_auto: ${token}\n`,
        },
        ...later,
      }),
      c(`upstream YAML repo_aliases=${token}`, timed(), {
        ...archived(BOUND),
        home: {
          [ARCHIVE]: BOUND,
          "assets.yaml": `preferences:\n  ledger:\n    repo_aliases: ${token}\n`,
        },
        defers: token !== "{}",
      }),
      c(`upstream YAML harnesses=${token}`, timed(), {
        ...archived(BOUND),
        home: { [ARCHIVE]: BOUND, "assets.yaml": `harnesses: ${token}\n` },
        defers: token !== "{}" && token !== "null",
      }),
    ];
  }),
]);

const ORACLE = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const PORT = new URL("./entry.ts", import.meta.url).href;
const RUN = `import { runRetroUpstream } from ${JSON.stringify(PORT)};
const result = runRetroUpstream("retro-check", process.argv.slice(1), {
  cwd: process.cwd(), assetsPath: process.env.AGENT_ORCHESTRATION_ASSETS, env: process.env
});
if (result.status !== "handled") throw Error(JSON.stringify(result));
process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode = result.exitCode;`;

function completion(child: ChildProcess) {
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal, stdout, stderr }));
  });
}

function opened(pid: number, lock: string): boolean {
  const dir = `/proc/${pid}/fd`;
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((fd) => {
    try {
      return readlinkSync(join(dir, fd)) === lock;
    } catch {
      return false;
    }
  });
}

const edits = {
  rotate: (active: string) => {
    renameSync(active, active + ".archive-0000000000000001");
    writeFileSync(active, rows(recorded()));
  },
  remove: (active: string) => rmSync(active),
  replace: (active: string) => {
    writeFileSync(active + ".new", BOUND + rows(recorded()));
    renameSync(active + ".new", active);
  },
};

async function againstWriter(node: boolean, edit: (active: string) => void) {
  const spec = c("waiter", timed(), {
    ledger: BOUND,
    assetsEnv: "cfg/assets.yaml",
    prepare: seedRetroLock,
  });
  const box = build(spec);
  const path = join(box.adir, LOCK);
  try {
    const bytes = readFileSync(path);
    const writer = holdLockDb(path);
    const argv = spec.args.slice(1);
    const child = node
      ? spawn(process.execPath, ["--input-type=module", "-e", RUN, "--", ...argv], {
          cwd: box.work,
          env: box.env,
          timeout: PROCESS_HANG_TIMEOUT_MS,
        })
      : spawn("python3", [ORACLE, ...spec.args], {
          cwd: box.work,
          env: { ...box.env, _AO_HANDED_OFF: "1" },
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
    const finished = completion(child);
    try {
      const deadline = performance.now() + 5_000;
      let waiting = false;
      while (child.pid !== undefined && performance.now() < deadline) {
        if (opened(child.pid, path)) {
          waiting = true;
          break;
        }
        await setTimeout(5);
      }
      assert.ok(waiting, "the waiter did not reach the lock");
      edit(join(box.adir, ACTIVE));
    } finally {
      writer.release();
      await finished;
    }
    assert.deepEqual(readFileSync(path), bytes);
    return { result: await finished, tree: snapshot(box.top) };
  } finally {
    rmSync(box.top, { recursive: true, force: true });
  }
}

for (const [name, edit] of Object.entries(edits)) {
  await test(
    `upstream sees ${name} after starting and before acquiring the retro lock`,
    {
      skip: process.platform !== "linux",
    },
    async () => {
      assert.deepEqual(await againstWriter(true, edit), await againstWriter(false, edit));
    },
  );
}
