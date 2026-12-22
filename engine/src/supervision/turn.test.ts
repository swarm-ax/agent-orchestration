// The supervisor's operator turn: the lease file `orch.py operator-turn` reads, taken and given
// back under a TypeScript-only SQLite lock. turn.process.test.ts runs the real Python command.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";

import { TurnError, acquireTurn, releaseTurn, type TurnRequest } from "./turn.ts";

/** Where `orch.py operator-turn` keeps the lease of RESOURCE, and the supervisor's lock beside it. */
function turnPaths(dir: string, resource: string) {
  const stem = join(dir, createHash("sha256").update(resource).digest("hex").slice(0, 32));
  return { state: `${stem}.json`, audit: `${stem}.audit.jsonl`, lock: `${stem}.json.sqlite-lock` };
}

const has = (text: string) => (error: unknown) =>
  error instanceof Error && error.message.includes(text);
const NOW = Date.parse("2026-12-21T10:00:00Z");
const RESOURCE = "fleet-supervisor:0123456789abcdef";

function scratch(): { root: string; dir: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-turn-"));
  return { root, dir: join(root, "operator-turns"), done: () => rmSync(root, { recursive: true }) };
}

function request(dir: string, extra: Partial<TurnRequest> = {}): TurnRequest {
  return {
    dir,
    resource: RESOURCE,
    owner: "supervisor:1@abcd1234",
    operation: "tick",
    ttlSeconds: 600,
    fingerprint: "0:0:0:0:0",
    nowMs: NOW,
    ...extra,
  };
}

const audit = (dir: string): Record<string, unknown>[] =>
  readFileSync(turnPaths(dir, RESOURCE).audit, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

void test("acquire writes Python's lease format, audits nothing routine; a second acquire is refused", () => {
  const { dir, done } = scratch();
  try {
    const first = acquireTurn(request(dir));
    assert.ok("turn" in first, JSON.stringify(first));
    const { state } = turnPaths(dir, RESOURCE);
    const text = readFileSync(state, "utf8");
    const lease = JSON.parse(text) as Record<string, unknown>;
    assert.deepEqual(Object.keys(lease), [
      "acquired_at",
      "expires_at",
      "fingerprint",
      "operation",
      "owner",
      "token_sha256",
    ]);
    assert.ok(text.startsWith('{"acquired_at": "2026-12-21T10:00:00+00:00", '), text);
    assert.equal(lease.expires_at, "2026-12-21T10:10:00+00:00");
    const digest = createHash("sha256").update(first.turn.token).digest("hex");
    assert.equal(lease.token_sha256, digest);
    assert.equal(statSync(state).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(
      existsSync(turnPaths(dir, RESOURCE).audit),
      false,
      "a routine turn is not audited",
    );
    const second = acquireTurn(request(dir, { owner: "supervisor:2@abcd1234", nowMs: NOW + 1000 }));
    assert.deepEqual(second, {
      refused: "held by supervisor:1@abcd1234 until 2026-12-21T10:10:00+00:00",
    });
    assert.equal(readFileSync(state, "utf8"), text, "a refusal changes nothing");
  } finally {
    done();
  }
});

void test("an expired lease is taken over and audited as expired-recovered", () => {
  const { dir, done } = scratch();
  try {
    assert.ok("turn" in acquireTurn(request(dir)));
    const later = acquireTurn(
      request(dir, { owner: "supervisor:2@ffff0000", nowMs: NOW + 600_000 }),
    );
    assert.ok("turn" in later, JSON.stringify(later));
    assert.deepEqual(
      audit(dir).map((row) => [row.event, row.owner, row.recovered_by ?? null]),
      [["expired-recovered", "supervisor:1@abcd1234", "supervisor:2@ffff0000"]],
    );
  } finally {
    done();
  }
});

void test("release removes the lease; only a failed or drifted turn is audited, then in full", () => {
  const { dir, done } = scratch();
  try {
    const held = acquireTurn(request(dir));
    assert.ok("turn" in held);
    assert.equal(releaseTurn(held.turn, "ok", "0:0:0:0:0", NOW + 5000), undefined);
    assert.equal(existsSync(turnPaths(dir, RESOURCE).state), false);
    const again = acquireTurn(request(dir, { nowMs: NOW + 6000 }));
    assert.ok("turn" in again);
    assert.equal(releaseTurn(again.turn, "failed", "1:2:3:4:5", NOW + 7000), undefined);
    assert.deepEqual(
      audit(dir).map((row) => [
        row.event,
        row.ts,
        row.outcome,
        row.drift,
        row.released_fingerprint,
      ]),
      [
        ["acquire", "2026-12-21T10:00:06+00:00", undefined, undefined, undefined],
        ["release", "2026-12-21T10:00:07+00:00", "failed", true, "1:2:3:4:5"],
      ],
    );
  } finally {
    done();
  }
});

void test("a turn broken or taken over while it ran is reported, never removed", () => {
  const { dir, done } = scratch();
  try {
    const held = acquireTurn(request(dir));
    assert.ok("turn" in held);
    const { state } = turnPaths(dir, RESOURCE);
    rmSync(state);
    const broken = releaseTurn(held.turn, "ok", null, NOW + 1000);
    assert.ok((broken ?? "").includes("was broken while the tick ran"), broken ?? "");
    const mine = acquireTurn(request(dir, { nowMs: NOW + 2000 }));
    assert.ok("turn" in mine);
    const other = acquireTurn(request(dir, { owner: "other", nowMs: NOW + 700_000 }));
    assert.ok("turn" in other);
    const text = readFileSync(state, "utf8");
    const lost = releaseTurn(mine.turn, "ok", null, NOW + 700_500);
    assert.ok((lost ?? "").includes("now held by other"), lost ?? "");
    assert.equal(readFileSync(state, "utf8"), text);
  } finally {
    done();
  }
});

void test("a symlinked or unreadable lease or lock is a visible error with its repair", () => {
  const { root, dir, done } = scratch();
  try {
    mkdirSync(dir, { mode: 0o700 });
    const { state, lock } = turnPaths(dir, RESOURCE);
    const target = join(root, "elsewhere.json");
    writeFileSync(target, "{}");
    symlinkSync(target, state);
    assert.throws(
      () => acquireTurn(request(dir)),
      (error: unknown) => {
        assert.ok(error instanceof TurnError);
        assert.ok(error.message.includes("not a regular file; remove it"), error.message);
        return true;
      },
    );
    assert.equal(readFileSync(target, "utf8"), "{}", "nothing is written through the link");
    rmSync(state);
    writeFileSync(state, "{not json");
    assert.throws(
      () => acquireTurn(request(dir)),
      has("orch.py operator-turn break --resource fleet-supervisor:0123456789abcdef --reason TEXT"),
    );
    rmSync(state);
    rmSync(lock, { force: true });
    symlinkSync(target, lock);
    assert.throws(() => acquireTurn(request(dir)), has("not a regular file; remove it"));
  } finally {
    done();
  }
});

void test("a symlinked operator-turns dir is refused", () => {
  const { root, dir, done } = scratch();
  try {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), dir);
    assert.throws(() => acquireTurn(request(dir)), has("not a directory"));
  } finally {
    done();
  }
});

void test("the SQLite lock: an orphan lock file is reused, a held one refuses without waiting long", () => {
  const { dir, done } = scratch();
  try {
    mkdirSync(dir, { mode: 0o700 });
    const { lock } = turnPaths(dir, RESOURCE);
    writeFileSync(lock, "", { mode: 0o600 });
    const held = acquireTurn(request(dir));
    assert.ok("turn" in held, "an orphan lock file from a crashed run does not block");
    assert.equal(releaseTurn(held.turn, "ok", null, NOW + 1), undefined);
    const other = new DatabaseSync(lock);
    try {
      other.exec("BEGIN IMMEDIATE");
      const busy = acquireTurn(request(dir, { nowMs: NOW + 2 }));
      assert.deepEqual(busy, { refused: `its lock ${lock} is busy` });
    } finally {
      other.close();
    }
    assert.ok(
      "turn" in acquireTurn(request(dir, { nowMs: NOW + 3 })),
      "the lock ends with its holder",
    );
  } finally {
    done();
  }
});

/** A lease another process wrote, expiring at `expires`; returns its bytes. */
function plant(dir: string, expires: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lease = {
    acquired_at: "2026-12-21T09:00:00+00:00",
    expires_at: expires,
    fingerprint: null,
    operation: "tick",
    owner: "crashed",
    token_sha256: "0".repeat(64),
  };
  const text = JSON.stringify(lease) + "\n";
  writeFileSync(turnPaths(dir, RESOURCE).state, text);
  return text;
}

const turnError = (text: string) => (error: unknown) =>
  error instanceof TurnError && error.message.includes(text);

void test("a lock file this user cannot write is refused, never opened read-only", () => {
  if (process.getuid?.() === 0) return;
  const { dir, done } = scratch();
  try {
    mkdirSync(dir, { mode: 0o700 });
    const { lock } = turnPaths(dir, RESOURCE);
    writeFileSync(lock, "", { mode: 0o400 });
    assert.throws(() => acquireTurn(request(dir)), turnError(`${lock} is not writable`));
    assert.equal(existsSync(turnPaths(dir, RESOURCE).state), false);
  } finally {
    done();
  }
});

void test("an operator-turns dir given with a trailing slash is still refused when it is a link", () => {
  const { root, dir, done } = scratch();
  try {
    const real = join(root, "real");
    mkdirSync(real);
    symlinkSync(real, dir);
    assert.throws(() => acquireTurn(request(`${dir}/`)), turnError("is not a directory"));
    assert.deepEqual(readdirSync(real), [], "nothing lands in the link's target");
  } finally {
    done();
  }
});

void test("an operator-turns path that is a file or a dangling link is a TurnError", () => {
  const { root, dir, done } = scratch();
  try {
    writeFileSync(dir, "");
    assert.throws(() => acquireTurn(request(dir)), turnError("is not a directory"));
    rmSync(dir);
    symlinkSync(join(root, "missing"), dir);
    assert.throws(() => acquireTurn(request(dir)), turnError("is not a directory"));
  } finally {
    done();
  }
});

void test("a lease whose expiry is not a real instant is unreadable, never taken over", () => {
  const { dir, done } = scratch();
  try {
    for (const expires of ["2026-99-99T99:99:99Z", "2026-02-30T10:00:00+00:00"]) {
      const text = plant(dir, expires);
      assert.throws(() => acquireTurn(request(dir)), turnError("is unreadable"), expires);
      assert.equal(readFileSync(turnPaths(dir, RESOURCE).state, "utf8"), text, expires);
      assert.equal(existsSync(turnPaths(dir, RESOURCE).audit), false, expires);
    }
  } finally {
    done();
  }
});

void test("a takeover whose audit log cannot be written leaves the expired lease as it was", () => {
  const { root, dir, done } = scratch();
  try {
    const { state, audit: log } = turnPaths(dir, RESOURCE);
    const text = plant(dir, "2026-12-21T09:10:00+00:00");
    symlinkSync(join(root, "elsewhere.jsonl"), log);
    assert.throws(() => acquireTurn(request(dir)), turnError("not a regular file"));
    assert.equal(readFileSync(state, "utf8"), text);
    rmSync(log);
    mkdirSync(log);
    assert.throws(() => acquireTurn(request(dir)), turnError("not a regular file"));
    assert.equal(readFileSync(state, "utf8"), text);
  } finally {
    done();
  }
});

void test("releasing a turn that already expired is refused, as Python refuses it", () => {
  const { dir, done } = scratch();
  try {
    const held = acquireTurn(request(dir));
    assert.ok("turn" in held);
    const { state, audit: log } = turnPaths(dir, RESOURCE);
    const text = readFileSync(state, "utf8");
    const late = NOW + 600_000;
    assert.throws(
      () => releaseTurn(held.turn, "ok", null, late),
      turnError("expired at 2026-12-21T10:10:00+00:00"),
    );
    assert.equal(readFileSync(state, "utf8"), text, "the next run takes it over, audited");
    assert.equal(existsSync(log), false);
  } finally {
    done();
  }
});

void test("a lock file that is not a SQLite database is a TurnError naming the fix", () => {
  const { dir, done } = scratch();
  try {
    mkdirSync(dir, { mode: 0o700 });
    const { lock } = turnPaths(dir, RESOURCE);
    writeFileSync(lock, "this is not a sqlite db! ".repeat(8), { mode: 0o600 });
    assert.throws(() => acquireTurn(request(dir)), turnError(`remove ${lock}`));
  } finally {
    done();
  }
});

void test("an audit write that writes nothing fails the takeover and leaves the expired lease", () => {
  const { dir, done } = scratch();
  try {
    const { state, audit: log } = turnPaths(dir, RESOURCE);
    const text = plant(dir, "2026-12-21T09:10:00+00:00");
    const writes = mock.method(fs, "writeSync", () => 0);
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => acquireTurn(request(dir)),
        turnError(`could not write the audit log ${log}`),
      );
    } finally {
      writes.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(state, "utf8"), text);
  } finally {
    done();
  }
});

/** The operator-turns dir named as `form` through a link to a real dir: refused, nothing written. */
function refusedThroughLink(form: (link: string) => string): void {
  const { root, dir, done } = scratch();
  try {
    const real = join(root, "real");
    mkdirSync(join(real, "sub"), { recursive: true });
    symlinkSync(real, dir);
    assert.throws(() => acquireTurn(request(form(dir))), turnError("is not a directory"));
    assert.deepEqual(readdirSync(real), ["sub"], "nothing lands in the link's target");
  } finally {
    done();
  }
}

void test("an operator-turns dir named as <link>/. is refused", () => {
  refusedThroughLink((link) => `${link}/.`);
});

void test("an operator-turns dir named as <link>/sub/.. is refused", () => {
  refusedThroughLink((link) => `${link}/sub/..`);
});

void test("a link among the parents of the operator-turns dir is allowed", () => {
  const { root, done } = scratch();
  try {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "config"));
    const held = acquireTurn(request(join(root, "config", "operator-turns")));
    assert.ok("turn" in held, JSON.stringify(held));
    assert.ok(existsSync(turnPaths(join(root, "real", "operator-turns"), RESOURCE).state));
  } finally {
    done();
  }
});

void test("release refuses an operator-turns dir that became a link while the tick ran", () => {
  const { root, dir, done } = scratch();
  try {
    const held = acquireTurn(request(dir));
    assert.ok("turn" in held);
    const moved = join(root, "moved");
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    assert.throws(() => releaseTurn(held.turn, "ok", null, NOW), turnError("is not a directory"));
    assert.ok(existsSync(turnPaths(moved, RESOURCE).state), "the lease stays");
  } finally {
    done();
  }
});
