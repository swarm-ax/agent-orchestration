// The supervisor's lease against the real `orch.py operator-turn`: a human can inspect, verify,
// release or break a supervisor turn, and a turn Python holds refuses the supervisor.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { acquireTurn, releaseTurn } from "./turn.ts";

/** Where `orch.py operator-turn` keeps the lease of RESOURCE, and the supervisor's lock beside it. */
function turnPaths(dir: string, resource: string) {
  const stem = join(dir, createHash("sha256").update(resource).digest("hex").slice(0, 32));
  return { state: `${stem}.json`, audit: `${stem}.audit.jsonl`, lock: `${stem}.json.sqlite-lock` };
}

const orch = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const RESOURCE = "fleet-supervisor:fedcba9876543210";

function python(assets: string, args: string[]) {
  const run = spawnSync(
    "python3",
    [orch, "operator-turn", ...args, "--resource", RESOURCE, "--assets", assets, "--json"],
    { encoding: "utf8" },
  );
  const data = run.stdout.trim() === "" ? {} : (JSON.parse(run.stdout) as Record<string, unknown>);
  return { status: run.status, data: (data.data ?? data) as Record<string, unknown>, run };
}

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-turn-py-"));
  const assets = join(root, "assets.yaml");
  writeFileSync(assets, "");
  return {
    assets,
    dir: join(root, "operator-turns"),
    done: () => rmSync(root, { recursive: true }),
  };
}

const request = (dir: string) => ({
  dir,
  resource: RESOURCE,
  owner: "supervisor:42@00ff00ff",
  operation: "tick",
  ttlSeconds: 600,
  fingerprint: "1:2:3:4:5",
  nowMs: Date.now(),
});

void test("orch.py operator-turn status, verify and release read a supervisor turn", () => {
  const { assets, dir, done } = scratch();
  try {
    const held = acquireTurn(request(dir));
    assert.ok("turn" in held);
    const status = python(assets, ["status"]);
    assert.equal(status.status, 0, status.run.stdout + status.run.stderr);
    assert.deepEqual(
      [status.data.state, status.data.owner, status.data.fingerprint, status.data.expired],
      ["held", "supervisor:42@00ff00ff", "1:2:3:4:5", false],
    );
    const refused = python(assets, ["acquire", "--owner", "human", "--operation", "fix"]);
    assert.equal(refused.status, 3, refused.run.stdout);
    const verify = python(assets, ["verify", `--token=${held.turn.token}`]);
    assert.equal(verify.status, 0, verify.run.stdout);
    const release = python(assets, ["release", `--token=${held.turn.token}`, "--outcome", "ok"]);
    assert.equal(release.status, 0, release.run.stdout);
    assert.equal(python(assets, ["status"]).data.state, "free");
  } finally {
    done();
  }
});

void test("an audited Python break invalidates the supervisor turn without failing it", () => {
  const { assets, dir, done } = scratch();
  try {
    const held = acquireTurn(request(dir));
    assert.ok("turn" in held);
    const broken = python(assets, ["break", "--reason", "stuck", "--actor", "human"]);
    assert.equal(broken.status, 0, broken.run.stdout);
    const note = releaseTurn(held.turn, "ok", null, Date.now()) ?? "";
    assert.ok(note.includes("was broken while the tick ran"), note);
    const rows = readFileSync(turnPaths(dir, RESOURCE).audit, "utf8").trimEnd().split("\n");
    assert.deepEqual(
      rows.map((row) => (JSON.parse(row) as Record<string, unknown>).event),
      ["break"],
    );
  } finally {
    done();
  }
});

void test("a turn Python holds refuses the supervisor with Python's holder and expiry", () => {
  const { assets, dir, done } = scratch();
  try {
    const taken = python(assets, ["acquire", "--owner", "human", "--operation", "repair"]);
    assert.equal(taken.status, 0, taken.run.stdout);
    const refused = acquireTurn(request(dir));
    assert.deepEqual(refused, { refused: `held by human until ${String(taken.data.expires_at)}` });
  } finally {
    done();
  }
});

void test("a FIFO at the lock or lease path is a visible error, never a hang", () => {
  const { dir, done } = scratch();
  try {
    mkdirSync(dir, { mode: 0o700 });
    for (const path of [turnPaths(dir, RESOURCE).lock, turnPaths(dir, RESOURCE).state]) {
      execFileSync("mkfifo", [path]);
      assert.throws(
        () => acquireTurn(request(dir)),
        (error: unknown) =>
          error instanceof Error && error.message === `${path} is not a regular file; remove it`,
      );
      rmSync(path);
    }
  } finally {
    done();
  }
});

void test("a FIFO at the audit log stops a takeover before the expired lease is replaced", () => {
  const { dir, done } = scratch();
  try {
    mkdirSync(dir, { mode: 0o700 });
    const { state, audit } = turnPaths(dir, RESOURCE);
    const lease = {
      acquired_at: "2026-12-21T09:00:00+00:00",
      expires_at: "2026-12-21T09:10:00+00:00",
      fingerprint: null,
      operation: "tick",
      owner: "crashed",
      token_sha256: "0".repeat(64),
    };
    writeFileSync(state, JSON.stringify(lease) + "\n");
    execFileSync("mkfifo", [audit]);
    assert.throws(
      () => acquireTurn(request(dir)),
      (error: unknown) =>
        error instanceof Error && error.message === `${audit} is not a regular file; remove it`,
    );
    assert.equal(readFileSync(state, "utf8"), JSON.stringify(lease) + "\n");
  } finally {
    done();
  }
});

const ULIMIT = spawnSync("bash", ["-c", "ulimit -f 1"]).status === 0;
const TURN = new URL("./turn.ts", import.meta.url).href;

/** `code` run with turn.ts as `turn` under `ulimit -f 1`, where a file stops at 1024 bytes. */
function limited(code: string): string {
  const script = `import * as turn from ${JSON.stringify(TURN)};
try { ${code}; console.log("ok"); } catch (error) {
  console.log(error instanceof turn.TurnError ? "TurnError: " + error.message : "raw: " + error);
}`;
  const shell = 'ulimit -f 1 && exec "$@"';
  const args = ["-c", shell, "bash", process.execPath, "--input-type=module", "-e", script];
  const run = spawnSync("bash", args, { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

/** An audit log of `size` bytes in valid JSONL, as earlier turns left it. */
const padded = (size: number): string => JSON.stringify({ pad: "x".repeat(size - 11) }) + "\n";

const expired = JSON.stringify({
  acquired_at: "2026-12-21T09:00:00+00:00",
  expires_at: "2026-12-21T09:10:00+00:00",
  fingerprint: null,
  operation: "tick",
  owner: "crashed",
  token_sha256: "0".repeat(64),
});

void describe("an audit write that fails changes no lease", () => {
  for (const [size, how] of [
    [1024, "fails outright"],
    [1000, "is cut short"],
  ] as const)
    void test(`a takeover whose audit append ${how} leaves the lease and the log as they were`, (t) => {
      // capability: the shell must support file size limits
      if (!ULIMIT) return t.skip("ulimit -f is unavailable in bash here");
      const { dir, done } = scratch();
      try {
        mkdirSync(dir, { mode: 0o700 });
        const { state, audit } = turnPaths(dir, RESOURCE);
        writeFileSync(state, expired + "\n");
        writeFileSync(audit, padded(size));
        const out = limited(`turn.acquireTurn(${JSON.stringify(request(dir))})`);
        assert.ok(out.startsWith(`TurnError: could not write the audit log ${audit}`), out);
        assert.equal(readFileSync(state, "utf8"), expired + "\n");
        assert.equal(readFileSync(audit, "utf8"), padded(size), "no torn row is left behind");
      } finally {
        done();
      }
    });

  void test("a failed turn whose audit append fails keeps its lease", (t) => {
    // capability: the shell must support file size limits
    if (!ULIMIT) return t.skip("ulimit -f is unavailable in bash here");
    const { dir, done } = scratch();
    try {
      const held = acquireTurn(request(dir));
      assert.ok("turn" in held);
      const { state, audit } = turnPaths(dir, RESOURCE);
      writeFileSync(audit, padded(1024));
      const out = limited(
        `turn.releaseTurn(${JSON.stringify(held.turn)}, "failed", null, Date.now())`,
      );
      assert.ok(out.startsWith(`TurnError: could not write the audit log ${audit}`), out);
      assert.ok(existsSync(state), "Python's order: audit first, then remove the lease");
    } finally {
      done();
    }
  });
});
