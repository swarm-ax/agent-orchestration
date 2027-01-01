import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  createBox,
  fixture,
  jsonLine,
  provenRound,
  type Box,
} from "../../tooling/parity/select-journal-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { loadSelectHost, selectHold, runSelect } from "./entry.ts";

const REVIEW_ARGS =
  "--role reviewer --implementer claude-opus-5-5 --complexity standard --risk low --available claude:claude-opus-5-5,codex:gpt-6-2-sol".split(
    " ",
  );
const PULL = "github.com/acme/orchard#7";
const argv = [...REVIEW_ARGS, "--ref", PULL, "--run-id", "auto"];
const same = argv.map((s) => (s.includes(",") ? "claude:claude-sonnet-5-5" : s));
const implicit = [...argv];
implicit.splice(implicit.indexOf("--available"), 2);
function unchanged(b: Box, args: string[]) {
  const before = readFileSync(b.ledger);
  resetWrite();
  const result = runSelect(args, b.env);
  assert.ok(readFileSync(b.ledger).equals(before), "unexpected ledger write");
  assert.equal(writeGuard(["select", ...args]), undefined);
  return result;
}
function guard(b: Box, capped = false) {
  const result = unchanged(b, same);
  assert.equal(result.kind, "handled");
  assert.equal(result.exitCode, capped ? 3 : 1);
  assert.ok(result.stdout.includes(capped ? "review-round --cap" : "same-family"));
  return result;
}
function unsupported(b: Box) {
  const path = join(b.work, ".git", "refs", "remotes");
  fs.mkdirSync(path + ".real");
  fs.symlinkSync(path + ".real", path);
}
for (const capped of [false, true])
  await test("G22 unsupported checkout still evaluates " + (capped ? "cap" : "C6"), () =>
    fixture((b) => {
      const expected = guard(b, capped);
      unsupported(b);
      assert.deepEqual(guard(b, capped), expected);
    }, capped),
  );
await test("unsupported checkout defers silently before recording", () =>
  fixture((b) => {
    unsupported(b);
    let locks = 0;
    b.env.selectHooks = {
      beforeLock: () => {
        locks++;
      },
    };
    assert.equal(unchanged(b, argv).kind, "defer");
    assert.equal(locks, 0);
  }));
for (const key of ["GIT_PAGER", "GIT_EDITOR"])
  await test(key + " preserves C6 and native recording", () =>
    fixture((b) => {
      const expected = guard(b);
      b.env.env = { ...b.env.env, [key]: "true" };
      assert.deepEqual(guard(b), expected);
      record(b);
    }),
  );
function record(b: Box, args = argv) {
  const result = runSelect(args, b.env);
  assert.equal(result.kind, "handled");
  assert.equal(result.exitCode, 0);
  assert.ok(readFileSync(b.ledger, "utf8").includes("select-receipt"));
}
for (const shape of ["include", "includeIf", "unborn slash branch"])
  for (const capped of [false, true])
    await test(shape + " preserves " + (capped ? "cap" : "C6"), () =>
      fixture((b) => {
        const expected = guard(b, capped);
        if (shape === "unborn slash branch")
          writeFileSync(join(b.work, ".git", "HEAD"), "ref: refs/heads/topic/new\n");
        else {
          const section = shape === "include" ? "include" : 'includeIf "gitdir:**/work/.git"';
          writeFileSync(join(b.root, "extra"), "[core]\n\tignorecase = false\n");
          fs.appendFileSync(
            join(b.work, ".git", "config"),
            "\n[" + section + "]\n\tpath = ../../extra\n",
          );
        }
        assert.deepEqual(guard(b, capped), expected);
      }, capped),
    );
for (const depth of ["store", "store/nested"])
  await test("regular cache through linked parent " + depth, () =>
    fixture((b) => {
      const path = join(b.root, depth);
      fs.renameSync(path, path + ".real");
      fs.symlinkSync(path + ".real", path);
      record(b, implicit);
      record(b);
    }),
  );
await test("leaf cache symlink defers without writing", () =>
  fixture((b, cache) => {
    fs.renameSync(cache, cache + ".real");
    fs.symlinkSync(cache + ".real", cache);
    assert.equal(unchanged(b, implicit).kind, "defer");
  }));
for (const state of ["missing", "stale"])
  await test("retry with " + state + " cache defers to capture", () =>
    fixture((b, cache) => {
      let retries = 0;
      b.env.selectHooks = {
        beforeLock: (attempt) => {
          if (attempt !== 0) return;
          if (state === "missing") fs.unlinkSync(cache);
          else {
            const data = JSON.parse(readFileSync(cache, "utf8")) as Record<string, unknown>;
            data.captured_at = "2000-01-01T00:00:00+00:00";
            writeFileSync(cache, JSON.stringify(data));
          }
        },
        onReload: () => {
          retries++;
        },
      };
      const result = unchanged(b, implicit);
      assert.equal(retries, 1);
      assert.equal(result.kind, "defer");
    }),
  );
function onFirstProbe(path: string, change: () => void) {
  const original = fs.lstatSync;
  let changed = false;
  fs.lstatSync = new Proxy(original, {
    apply(target, self, args: unknown[]) {
      if (
        !changed &&
        args[0] === path &&
        ["probeFile", "captureInputs", "scanExisting"].some(
          (name) => new Error().stack?.includes(name) === true,
        )
      ) {
        changed = true;
        change();
      }
      return Reflect.apply(target, self, args) as unknown;
    },
  });
  syncBuiltinESMExports();
  return () => {
    fs.lstatSync = original;
    syncBuiltinESMExports();
    assert.equal(changed, true);
  };
}

for (const input of ["policy", "offers"])
  await test(`select cannot use stale ${input} before the journal's first probe`, () => {
    const box = createBox({ rawLedger: "" });
    const policy = input === "policy";
    const file = join(box.work, policy ? "AGENTS.md" : "offers.txt");
    const args = [...argv];
    if (!policy) {
      const index = args.indexOf("--available") + 1;
      writeFileSync(file, args[index] ?? "");
      args[index] = "@" + file;
    }
    const restore = onFirstProbe(file, () =>
      writeFileSync(
        file,
        policy
          ? '## Orchestration\n\n- Repo-name: orchard\n- Board: {"state_prefixes":{"needs-owner":["decide"]}}\n'
          : "",
      ),
    );
    try {
      resetWrite();
      const result = runSelect(args, box.env);
      assert.ok(result.kind === "defer" || result.exitCode !== 0);
      assert.equal(statSync(box.ledger).size, 0);
      assert.equal(writeGuard(["select", ...args]), undefined);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
      restore();
    }
  });
for (const name of ["cache", "assets"])
  await test("implicit offers cannot outlive the " + name + " used to admit them", () =>
    fixture((b, cache) => {
      const path = name === "cache" ? cache : b.env.assetsPath;
      const restore = onFirstProbe(path, () => {
        if (name === "cache") fs.unlinkSync(cache);
        else fs.appendFileSync(path, "  - id: antigravity\n    status: ok\n");
      });
      try {
        const result = unchanged(b, implicit);
        assert.ok(result.kind === "defer" || result.exitCode !== 0);
      } finally {
        restore();
      }
    }),
  );
const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function pythonHolds(b: Box) {
  const before = readFileSync(b.ledger, "utf8");
  const result = spawnSync("python3", ["-I", orch, "select", ...argv], {
    cwd: b.work,
    env: { ...b.env.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(result.status, 3, `Python: ${result.stdout} ${result.stderr}`);
  assert.ok(result.stdout.includes("review-round --cap"));

  assert.ok(readFileSync(b.ledger, "utf8") === before);
  return { kind: "handled", exitCode: 3, stdout: result.stdout, stderr: result.stderr };
}

function underLock(b: Box, oracle: ReturnType<typeof pythonHolds>, mutate: () => void): void {
  let expectedLedger = "";
  const originalExec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
    ?.value as DatabaseSync["exec"];
  let armed = false;
  let mutated = false;
  DatabaseSync.prototype.exec = function (sql: string) {
    const result = originalExec.call(this, sql);
    if (armed && !mutated && sql.trim().toUpperCase() === "BEGIN IMMEDIATE") {
      mutated = true;
      mutate();
      expectedLedger = readFileSync(b.ledger, "utf8");
    }
    return result;
  };
  try {
    resetWrite();
    const result = runSelect(argv, {
      ...b.env,
      selectHooks: {
        beforeLock: () => {
          armed = true;
        },
      },
    });
    assert.equal(mutated, true, "mutation must occur under the lock");
    const after = readFileSync(b.ledger, "utf8");
    const receipt = after
      .split("\n")
      .filter(Boolean)
      .some((line) => (JSON.parse(line) as Record<string, unknown>).event === "select-receipt");
    const wrote = writeGuard(["select", ...argv]) !== undefined;
    assert.ok(after === expectedLedger, "Python holds: ledger must remain unchanged");
    assert.equal(receipt, false, "Python holds: no select-receipt may be written");
    assert.equal(wrote, false, "Python holds: engine must not write");
    if (result.kind !== "defer") assert.deepEqual(result, oracle);
  } finally {
    DatabaseSync.prototype.exec = originalExec;
  }
}

await test("E3 select rejects an in-place ledger prefix rewrite followed by an append", () => {
  const after = [0, 1, 2].map((i) => jsonLine(provenRound(i))).join("");
  const pad = jsonLine({
    event: "usage",
    x: " ".repeat(after.length - jsonLine({ event: "usage", x: "" }).length),
  });
  const finalLedger = after + jsonLine({ event: "usage" });
  const b = createBox({ rawLedger: pad });
  try {
    writeFileSync(b.ledger, finalLedger);
    const oracle = pythonHolds(b);
    writeFileSync(b.ledger, pad);
    const inode = statSync(b.ledger).ino;
    underLock(b, oracle, () => {
      writeFileSync(b.ledger, finalLedger);
      assert.equal(statSync(b.ledger).ino, inode);
    });
  } finally {
    rmSync(b.root, { recursive: true, force: true });
  }
});

await test("E3 select rejects policy changes between first check and policy read", () => {
  const b = createBox({ rawLedger: jsonLine(provenRound(0)) });
  const path = join(b.work, "AGENTS.md");
  const line = '- Review-options: {"max_rounds":1}\n';
  const policy = readFileSync(path, "utf8") + line;
  writeFileSync(path, policy);
  const oracle = pythonHolds(b);
  const restore = onFirstProbe(path, () => writeFileSync(path, policy.replace(line, "")));
  try {
    underLock(b, oracle, () => writeFileSync(path, policy));
  } finally {
    restore();
    rmSync(b.root, { recursive: true, force: true });
  }
});

await test("the cap consumes the policy captured before ranking even if the file is restored", () => {
  const box = createBox({ rawLedger: jsonLine(provenRound(0)) });
  try {
    const path = join(box.work, "AGENTS.md");
    const plain = readFileSync(path, "utf8");
    const capped = plain + '- Review-options: {"max_rounds":1}\n';
    writeFileSync(path, capped);
    const host = loadSelectHost(box.env);
    writeFileSync(path, plain);
    const result = selectHold({ ref: PULL }, host, box.env);
    writeFileSync(path, capped);
    assert.equal(result.hold?.includes("review-round --cap"), true);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

for (const capped of [false, true])
  await test("F2 racy >4 MiB archive still evaluates " + (capped ? "cap" : "C6"), () =>
    fixture((b) => {
      const expected = guard(b, capped);
      const big = jsonLine({ event: "usage", pad: "x".repeat(4 * 1024 * 1024 + 64) });
      writeFileSync(b.ledger + ".archive-0000000000000001", big);
      assert.deepEqual(guard(b, capped), expected);
      if (!capped) {
        let locks = 0;
        b.env.selectHooks = {
          beforeLock: () => {
            locks++;
          },
        };
        record(b);
        assert.equal(locks, 1);
      }
    }, capped),
  );

for (const capped of [false, true])
  await test(
    "F3 valid last row without final newline still evaluates " + (capped ? "cap" : "C6"),
    () =>
      fixture((b) => {
        const expected = guard(b, capped);
        const raw = capped
          ? readFileSync(b.ledger, "utf8").trimEnd()
          : JSON.stringify({ event: "usage" });
        writeFileSync(b.ledger, raw);
        assert.deepEqual(guard(b, capped), expected);
        if (!capped) {
          let locks = 0;
          b.env.selectHooks = {
            beforeLock: () => {
              locks++;
            },
          };
          assert.equal(unchanged(b, argv).kind, "defer");
          assert.equal(locks, 0);
        }
      }, capped),
  );

await test("F5 held cap skips archive cache write when a defer is pending", () =>
  fixture((b) => {
    const archive = b.ledger + ".archive-0000000000000001";
    writeFileSync(archive, readFileSync(b.ledger));
    writeFileSync(b.ledger, "");
    unsupported(b);
    const realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    try {
      guard(b, true);
    } finally {
      Date.now = realNow;
    }
    assert.equal(fs.existsSync(join(b.root, "home", "cache")), false);
  }, true));

await test("G22 non-plan .log.md directory in plans does not block C6 or cap", () =>
  fixture((b) => {
    const expected = guard(b, false);
    fs.mkdirSync(join(b.root, "home", "plans", "noise.log.md"));
    assert.deepEqual(guard(b, false), expected);
    record(b);
  }));

await test("G25(c) paused plan over 8 MiB still defers before cap", () =>
  fixture((b) => {
    const pad = "a".repeat(8 * 1024 * 1024 + 64);
    writeFileSync(
      join(b.root, "home", "plans", "paused.md"),
      `<!-- orch:paused ref ${PULL} -->\n${pad}\n`,
    );
    assert.equal(unchanged(b, same).kind, "defer");
  }, true));

for (const shape of ["symlink", "oversized", "dangling"] as const)
  await test(
    "G25(a) explicit --available with " +
      shape +
      " discovery cache evaluates cap and records natively",
    () => {
      const breakCache = (b: Box, cache: string) => {
        if (shape === "symlink") {
          fs.renameSync(cache, cache + ".real");
          fs.symlinkSync(cache + ".real", cache);
        } else if (shape === "oversized") {
          writeFileSync(cache, " ".repeat(1_048_577));
        } else {
          fs.unlinkSync(cache);
          fs.symlinkSync(join(b.root, "missing-cache.json"), cache);
        }
      };
      fixture((b, cache) => {
        const expected = guard(b, true);
        breakCache(b, cache);
        assert.deepEqual(guard(b, true), expected);
      }, true);
      fixture((b, cache) => {
        breakCache(b, cache);
        record(b);
      }, false);
    },
  );

await test("G25(a) implicit --available with 1,048,577-byte cache defers instead of holding", () =>
  fixture((b, cache) => {
    writeFileSync(cache, " ".repeat(1_048_577));
    assert.equal(unchanged(b, implicit).kind, "defer");
  }));

for (const capped of [false, true]) {
  for (const shape of ["changed", "dangling"]) {
    const hold = !capped && shape === "changed";
    const title = hold
      ? "changed owner plan preserves the C6 hold without a receipt"
      : shape + " owner plan defers before " + (capped ? "cap" : "C6");
    await test(title, () =>
      fixture((b) => {
        const path = join(b.root, "home", "plans", "question.md");
        if (shape === "dangling") fs.symlinkSync("missing", path);
        else writeFileSync(path, "# Draft\n");
        const restore =
          shape === "changed"
            ? onFirstProbe(b.ledger, () => writeFileSync(path, "# Changed\n"))
            : undefined;
        try {
          // Delegating after a proven omission would let Python bypass C6.
          if (hold) guard(b);
          else assert.equal(unchanged(b, same).kind, "defer");
        } finally {
          restore?.();
        }
      }, capped),
    );
  }
}

const question = `## Current state
| ID | State | Ref | Needs owner | Decisions |
| A | pending | cut | yes: Ship? | [] |
`;
const answered = question.replace("[]", '[{"at":"2026-01-01","question":"Ship?","text":"yes"}]');
for (const alias of [false, true])
  await test(
    alias
      ? "two names for one question resolve once"
      : "a new answer before the receipt invalidates the selection",
    () =>
      fixture((b) => {
        const path = join(b.root, "home", "plans", "question.md");
        writeFileSync(path, alias ? answered : question);
        if (alias) fs.symlinkSync("question.md", join(b.root, "home", "plans", "alias.md"));
        let attempts = 0;
        b.env.selectHooks = {
          beforeLock: () => {
            attempts++;
            writeFileSync(path, answered);
          },
        };
        const result = unchanged(
          b,
          argv.map((value) => (value === PULL ? "cut" : value)),
        );
        assert.equal(attempts, alias ? 0 : 1);
        assert.equal(result.kind, "handled");
        assert.ok(result.stdout.includes(alias ? "(alias.md/A)" : "(question.md/A)"));
      }),
  );

await test("tracked implementer discards stale grant order after a reset policy change", () =>
  fixture((b) => {
    const args = ["--role", "implementer", ...argv.slice(4), "--repo-dir", "."];
    const path = b.env.assetsPath;
    const original =
      readFileSync(path, "utf8") +
      "preferences:\n  approved_emergency:\n" +
      "    - {target: claude-opus-5-5, when: {risk: [high]}}\n" +
      "    - {target: gpt-6-2-sol, when: {risk: [high]}}\n";
    writeFileSync(path, original);
    const attempts: number[] = [];
    b.env.selectHooks = {
      beforeLock: (attempt) => {
        attempts.push(attempt);
        if (attempt === 0)
          writeFileSync(path, original.replace("id: codex", "id: codex\n    manual_reset: true"));
      },
    };
    const result = runSelect(args, b.env);
    assert.deepEqual(attempts, [0, 1]);
    assert.equal(result.kind, "handled");
    assert.ok(result.stdout.startsWith("note: grant for gpt-6-2-sol skipped:"), result.stdout);
    assert.equal(readFileSync(b.ledger, "utf8").split('"select-receipt"').length, 2);
  }));
