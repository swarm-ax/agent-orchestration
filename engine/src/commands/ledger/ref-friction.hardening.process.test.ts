import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs, {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import type { CommandResult } from "../shared/result.ts";
import { runLedgerMutation } from "./entry.ts";

// The hardening of #1501/#1522 for the routes `log --event friction` and `log --event complete
// --ref`: the open never follows a link, a failure after the first byte is loud and final, `TZ`
// and `PATH` are checked before any file exists, and Python writers share the lock.
const NOW = ["--now", "2026-01-01T00:00:00+00:00"];
const SEED =
  JSON.stringify({
    ts: "2025-12-31T00:00:00+00:00",
    event: "select",
    repo: "r",
    surface: "subagent",
    complexity: "hard",
    risk: "low",
    provider: "p",
    model: "m",
    effort: "low",
    ui: false,
    reviewer: null,
    outcome: null,
    findings: null,
    ref: "item-1",
    role: "reviewer",
    service_tier: "default",
    quota_multiplier: 1,
    ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "item-1" },
  }) + "\n";
type Route = { name: string; argv: string[]; seed: string; event: string };
const ROUTES: Route[] = [
  {
    name: "friction",
    event: "friction",
    seed: "",
    argv: "--event friction --repo r --ref item-1 --note hello --category navigation --severity P2".split(
      " ",
    ),
  },
  {
    name: "complete --ref",
    event: "complete",
    seed: SEED,
    argv: "--event complete --repo r --ref item-1 --outcome ok --role reviewer".split(" "),
  },
  {
    name: "select --ref",
    event: "select",
    seed: "",
    argv: "--event select --repo r --ref item-1 --complexity hard --risk low --provider p --model m --effort low --role reviewer".split(
      " ",
    ),
  },
];
const root0 = typeof process.getuid === "function" && process.getuid() === 0;

type Sandbox = { dir: string; ledger: string; lock: string };
type Call = (...args: unknown[]) => unknown;

function sandbox(route: Route): Sandbox {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "ledger-ref-"));
  const box = { dir, ledger: join(dir, "ledger.jsonl"), lock: join(dir, "ledger.jsonl.lock") };
  if (route.seed !== "") writeFileSync(box.ledger, route.seed);
  return box;
}

function run(
  box: Sandbox,
  route: Route,
  over: Record<string, string | undefined> = {},
  stamp = true,
): CommandResult {
  const env = {
    PATH: process.env.PATH,
    HOME: box.dir,
    AGENT_ORCHESTRATION_ASSETS: join(box.dir, "assets.yaml"),
    AO_HOST_ID: "h",
    ...over,
  };
  const before = readdirSync("/proc/self/fd").length;
  const result = runLedgerMutation("log", [...route.argv, ...(stamp ? NOW : [])], {
    cwd: box.dir,
    assetsPath: join(box.dir, "assets.yaml"),
    env,
    skillVersion: "1.0.0",
  });
  assert.equal(readdirSync("/proc/self/fd").length, before, "no descriptor may leak");
  return result;
}

const rows = (box: Sandbox): string[] =>
  readFileSync(box.ledger, "utf8")
    .split("\n")
    .filter((line) => line !== "");

function wrapped<T>(
  name: "openSync" | "fsyncSync" | "writeSync",
  wrap: (original: Call, ...args: unknown[]) => unknown,
  body: () => T,
): T {
  const host = fs as unknown as Record<string, Call>;
  const original = host[name] as Call;
  mock.method(host, name, (...args: unknown[]) => wrap(original, ...args));
  syncBuiltinESMExports();
  try {
    return body();
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}

const target = (fd: unknown): string => {
  try {
    return readlinkSync(`/proc/self/fd/${String(fd)}`);
  } catch {
    return "";
  }
};
const reasonOf = (result: CommandResult): string =>
  result.status === "defer" ? result.reason : "";
const eio = (): Error => Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
function loud(result: CommandResult): { exitCode: number; stderr: string } {
  if (result.status !== "handled") throw new Error(`expected handled: ${JSON.stringify(result)}`);
  return result;
}

for (const route of ROUTES) {
  await test(`${route.name}: a plain ledger and lock are opened once for the write`, () => {
    const box = sandbox(route);
    try {
      const opened: string[] = [];
      wrapped(
        "openSync",
        (original, file, ...rest) => {
          if (file === box.ledger || file === box.lock) opened.push(String(file));
          return original(file, ...rest);
        },
        () => assert.equal(run(box, route).status, "handled"),
      );
      // a complete reads the ledger once before it takes the lock, without ever creating it
      const reads = route.event === "complete" ? [box.ledger] : [];
      assert.deepEqual(opened, [...reads, box.lock, box.ledger]);
      assert.equal(rows(box).length, route.seed === "" ? 1 : 2);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  for (const swapped of ["ledger", "lock"] as const)
    for (const kind of ["regular", "dangling", "fifo"] as const)
      await test(`${route.name}: the ${swapped} swapped for a ${kind} link after the preflight is not followed`, () => {
        const box = sandbox(route);
        try {
          const victim = join(box.dir, "victim");
          if (kind === "regular") writeFileSync(victim, "keep\n");
          if (kind === "fifo") execFileSync("mkfifo", [victim]);
          const reader =
            kind === "fifo" ? openSync(victim, constants.O_RDONLY | constants.O_NONBLOCK) : -1;
          const path = swapped === "ledger" ? box.ledger : box.lock;
          let swaps = 0;
          wrapped(
            "openSync",
            (original, file, ...rest) => {
              if (file === path && swaps++ === 0) {
                rmSync(path, { force: true });
                symlinkSync(victim, path);
              }
              return original(file, ...rest);
            },
            () => assert.equal(run(box, route).status, "defer"),
          );
          if (kind === "regular") assert.equal(readFileSync(victim, "utf8"), "keep\n");
          if (kind === "dangling") assert.ok(!readdirSync(box.dir).includes("victim"));
          if (reader >= 0) {
            assert.equal(readSync(reader, Buffer.alloc(16), 0, 16, null), 0, "nothing was written");
            closeSync(reader);
          }
        } finally {
          rmSync(box.dir, { recursive: true, force: true });
        }
      });

  await test(`${route.name}: an fsync failure after the write is loud and the row is not retried`, () => {
    const box = sandbox(route);
    try {
      const result = loud(
        wrapped(
          "fsyncSync",
          (original, fd) => {
            if (target(fd) === box.ledger) throw eio();
            return original(fd);
          },
          () => run(box, route),
        ),
      );
      assert.notEqual(result.exitCode, 0);
      assert.match(
        result.stderr,
        pythonRegex(String.raw`^error: syncing the row failed: EIO`, "m"),
      );
      assert.match(result.stderr, pythonRegex(String.raw`^action: inspect `, "m"));
      const written = route.seed === "" ? 1 : 2;
      assert.equal(rows(box).length, written, "the row is on disk exactly once");
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  await test(`${route.name}: a write that fails half way is loud (short write) and never a defer`, () => {
    const box = sandbox(route);
    try {
      let calls = 0;
      const result = loud(
        wrapped(
          "writeSync",
          (original, fd, buffer, at) => {
            if (target(fd) !== box.ledger) return original(fd, buffer, at);
            if (++calls === 1) return original(fd, buffer, at, 9);
            throw eio();
          },
          () => run(box, route),
        ),
      );
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, pythonRegex(String.raw`^error: writing the row failed`));
      assert.match(result.stderr, pythonRegex(String.raw`^action: inspect `, "m"));
      assert.equal(readFileSync(box.ledger, "utf8").length, SEED_LENGTH(route) + 9);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });

  await test(`${route.name}: without flock and python3 on PATH nothing is created`, () => {
    for (const path of ["/nonexistent", "", "relative/bin"]) {
      const box = sandbox(route);
      const before = readdirSync(box.dir);
      try {
        const result = run(box, route, { PATH: path });
        assert.equal(result.status, "defer", path);
        assert.match(reasonOf(result), pythonRegex(String.raw`flock or python3`));
        assert.deepEqual(readdirSync(box.dir), before, "no lock file left behind");
      } finally {
        rmSync(box.dir, { recursive: true, force: true });
      }
    }
  });

  await test(`${route.name}: a stamp without --now needs the caller's TZ to match this process's`, () => {
    const saved = process.env.TZ;
    const cases: [string | undefined, (string | undefined)[], string | undefined][] = [
      [undefined, ["", "Asia/Kolkata"], undefined],
      ["", [undefined, "Asia/Kolkata"], ""],
      ["UTC", [undefined, "", "Asia/Kolkata"], "UTC"],
    ];
    try {
      for (const [own, differing, same] of cases) {
        if (own === undefined) delete process.env.TZ;
        else process.env.TZ = own;
        for (const zone of differing) {
          const box = sandbox(route);
          const before = readdirSync(box.dir);
          try {
            const result = run(box, route, { TZ: zone }, false);
            assert.equal(result.status, "defer", `${String(own)} vs ${String(zone)}`);
            assert.equal(reasonOf(result), "TZ differs from process TZ");
            assert.deepEqual(readdirSync(box.dir), before, "no ledger and no lock file");
          } finally {
            rmSync(box.dir, { recursive: true, force: true });
          }
        }
        const box = sandbox(route);
        try {
          assert.equal(run(box, route, { TZ: same }, false).status, "handled");
          assert.equal(run(box, route, { TZ: "Asia/Kolkata" }).status, "handled", "--now wins");
        } finally {
          rmSync(box.dir, { recursive: true, force: true });
        }
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
}

function SEED_LENGTH(route: Route): number {
  return Buffer.byteLength(route.seed);
}

await test("a ledger read for a complete is never created, followed or left open", () => {
  const route = ROUTES[1] as Route;
  const box = sandbox(route);
  try {
    rmSync(box.ledger);
    const result = wrapped(
      "openSync",
      (original, file, ...rest) => {
        if (file === box.ledger && !readdirSync(box.dir).includes("ledger.jsonl")) {
          const flags = Number(rest[0]);
          assert.ok(
            (flags & constants.O_NOFOLLOW) !== 0 && (flags & constants.O_NONBLOCK) !== 0,
            "the read never follows a link and never blocks",
          );
        }
        return original(file, ...rest);
      },
      () => run(box, route),
    );
    assert.equal(result.status, "handled");
    assert.match(
      rows(box)[0] ?? "",
      pythonRegex(String.raw`"event":"complete".*"select_missing":true`),
    );
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("the new modules never stat the ledger or its lock file", () => {
  const source = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
  for (const file of ["./attempt.ts", "./log.ts"])
    assert.doesNotMatch(
      source(file),
      pythonRegex(String.raw`\b(?:existsSync|statSync|accessSync)\(`),
      file,
    );
});

// Python and TypeScript writers of these two routes racing on one ledger: nothing is torn, lost or repeated.
const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);

function python(dir: string, argv: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", [orch.pathname, "log", ...argv], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
        AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml"),
        AO_HOST_ID: "mixed-host",
      },
    });
    let said = "";
    child.stdout.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`python: ${code} ${said}`)),
    );
  });
}

await test("Python and TypeScript friction and complete --ref writers share one ledger", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "ledger-mixed-"));
  try {
    mkdirSync(join(dir, "work"));
    const count = 48;
    const argvOf = (index: number): string[] =>
      index % 2 === 0
        ? [
            "--event",
            "friction",
            "--repo",
            "mixed",
            "--ref",
            `item-${index}`,
            "--note",
            `row ${index}`,
            "--category",
            "navigation",
            "--severity",
            "P3",
            ...NOW,
          ]
        : [
            "--event",
            "complete",
            "--repo",
            "mixed",
            "--ref",
            `item-${index}`,
            "--outcome",
            "ok",
            "--role",
            "reviewer",
            "--complexity",
            "hard",
            "--risk",
            "low",
            "--provider",
            "p",
            "--model",
            "m",
            "--effort",
            "low",
            ...NOW,
          ];
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      AGENT_ORCHESTRATION_ASSETS: join(dir, "assets.yaml"),
      AO_HOST_ID: "mixed-host",
    };
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        index % 4 < 2
          ? python(dir, argvOf(index))
          : Promise.resolve().then(() => {
              const result = runLedgerMutation("log", argvOf(index), {
                cwd: dir,
                assetsPath: join(dir, "assets.yaml"),
                env,
                skillVersion: "1.0.0",
              });
              assert.equal(result.status, "handled");
            }),
      ),
    );
    const text = readFileSync(join(dir, "ledger.jsonl"), "utf8");
    assert.ok(text.endsWith("\n"));
    const all = text
      .slice(0, -1)
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(all.length, count);
    assert.deepEqual(
      all.map((row) => String(row.ref)).toSorted(),
      Array.from({ length: count }, (_, index) => `item-${index}`).toSorted(),
    );
    assert.equal(new Set(all.map((row) => row.idempotency_key)).size, count);
    for (const row of all) assert.equal(row.host_id, "mixed-host");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("python3 alone on PATH takes the lock for a friction row", () => {
  const route = ROUTES[0] as Route;
  const box = sandbox(route);
  try {
    const bin = join(box.dir, "bin");
    mkdirSync(bin);
    const found = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
    symlinkSync(found, join(bin, "python3"));
    assert.equal(run(box, route, { PATH: bin }).status, "handled");
    assert.equal(rows(box).length, 1);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a directory the writer cannot read defers a friction row before anything is created", () => {
  if (root0) return; // permission bits do not bind root
  const route = ROUTES[0] as Route;
  const box = sandbox(route);
  try {
    fs.chmodSync(box.dir, 0o311);
    const result = run(box, route);
    fs.chmodSync(box.dir, 0o755);
    assert.equal(result.status, "defer");
    assert.deepEqual(readdirSync(box.dir), [], "no ledger and no lock file");
  } finally {
    fs.chmodSync(box.dir, 0o755);
    rmSync(box.dir, { recursive: true, force: true });
  }
});
