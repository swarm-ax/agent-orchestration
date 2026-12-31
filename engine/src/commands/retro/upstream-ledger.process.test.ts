// Case table for upstream routing with an existing retro lock.
// Active or archived start + current filing: approval hold or first recorded issue, no writes.
// A matching close clears the current start. A filing with the same ref replaces it even when
// issue is empty. Empty released values keep a filing active. Empty recorded issues are skipped.
// Rotation, removal or replacement before the lock: decide from the resulting segments.
// Missing/empty lock, unsupported JSON/layout/config or a forge call: defer without creating a
// lock or changing any file. Flags can refuse before touching the ledger. No route invokes gh.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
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

import { dispatchSliceC } from "../../slice-router/entry.ts";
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
  via,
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
  prepare: seedRetroLock,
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
  c("upstream leaves a missing lock to Python", timed(), { ledger: BOUND, ...later }),
  c("upstream leaves an empty lock to Python", timed(), {
    ledger: BOUND,
    home: { [LOCK]: "" },
    ...later,
  }),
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
      c(`upstream YAML harnesses=${token} stays with Python`, timed(), {
        ...archived(BOUND),
        home: { [ARCHIVE]: BOUND, "assets.yaml": `harnesses: ${token}\n` },
        ...later,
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
          timeout: 15_000,
        })
      : spawn("python3", [ORACLE, ...spec.args], {
          cwd: box.work,
          env: { ...box.env, _AO_HANDED_OFF: "1" },
          timeout: 15_000,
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

await test("Slice C passes upstream TZ as given and the existing lock needs no PATH", () => {
  const spec = c("timezone", via(), { ledger: BOUND, prepare: seedRetroLock });
  const box = build(spec);
  const saved = process.env.TZ;
  const run = (TZ: string | undefined) =>
    dispatchSliceC("retro-check", spec.args.slice(1), {
      cwd: box.work,
      assetsPath: box.assets,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env: TZ === undefined ? {} : { TZ },
        nativeAvailable: true,
        nodeAvailable: true,
      },
    });
  try {
    process.env.TZ = "UTC";
    const differs = { status: "defer", reason: "TZ differs" };
    // Use a live start to make the handler consult the wall clock.
    writeFileSync(
      join(box.adir, ACTIVE),
      rows(start({ ts: new Date().toISOString().slice(0, 19) + "Z" }), filing()),
    );
    assert.deepEqual(run(undefined), differs);
    assert.deepEqual(run(""), differs);
    assert.equal(run("UTC").status, "handled");
    delete process.env.TZ;
    assert.deepEqual(run(""), differs);
    assert.equal(run(undefined).status, "handled");
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
    rmSync(box.top, { recursive: true, force: true });
  }
});
