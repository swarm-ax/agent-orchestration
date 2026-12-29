// `dispatch-check` beside other writers: rows appended while it reads, and archives across retries.
import assert from "node:assert/strict";
import fs, {
  appendFileSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { settledClock, watchReads } from "../../tooling/parity/ledger-read-watch.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck, type DispatchEnv } from "./entry.ts";
import {
  flags,
  lines,
  NOW,
  receipt,
  ref,
  round,
  sandbox,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

const ARCHIVE = "ledger.jsonl.archive-0000000000000001";
const ANCHORS = 2 * 4096;
const usage = lines({ event: "usage", ts: NOW, repo: "r", ref: cleanRef(ref), tokens: 10 });
const padding = usage.repeat(2_000);

function withBox<T>(files: { ledger: string; archive?: string }, body: (box: Sandbox) => T): T {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-append-")));
  try {
    const extra = files.archive === undefined ? {} : { files: { [ARCHIVE]: files.archive } };
    return body(sandbox({ name: "append", ledger: files.ledger, ...extra }, base));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
const envOf = (box: Sandbox): DispatchEnv => ({
  cwd: box.cwd,
  assetsPath: join(box.home, "assets.yaml"),
  repoRoot: box.work,
  env: box.env,
});

for (const [name, change, reloads] of [
  ["a usage row", usage, 0],
  ["a round of the same item", lines(round({ run_id: "r-concurrent" })), 1],
] as const)
  void test(`dispatch-check while ${name} arrives mid-read answers as Python does after it`, () => {
    const start = lines(receipt());
    const native = withBox({ ledger: start }, (box) => {
      const ledger = join(box.home, "ledger.jsonl");
      let [pending, seen] = [true, 0];
      const arrive = () => {
        if (!pending) return;
        pending = false;
        appendFileSync(ledger, change);
      };
      const out = watchReads(ledger, arrive, () =>
        runDispatchCheck(flags(), envOf(box), {
          onReload: () => {
            seen++;
          },
        }),
      );
      assert.equal(pending, false);
      assert.equal(seen, reloads, JSON.stringify(out));
      return out;
    });
    if (native.status !== "handled") throw new Error(`deferred: ${native.reason}`);
    withBox({ ledger: start + change }, (box) => {
      const py = box.python(flags());
      assert.deepEqual(
        [native.exitCode, native.stdout, native.stderr],
        [py.status, py.stdout, py.stderr],
      );
    });
  });

for (const replaced of [false, true])
  void test(`a dispatch-check retry after ${replaced ? "a replaced" : "an unchanged"} archive`, () => {
    withBox({ ledger: "", archive: padding + lines(receipt()) }, (box) => {
      const [ledger, archive] = [join(box.home, "ledger.jsonl"), join(box.home, ARCHIVE)];
      const next = padding + usage + lines(receipt());
      const bytes = [0, 0];
      let attempt = 0;
      const out = settledClock(() =>
        watchReads(
          archive,
          (n) => {
            bytes[attempt] = (bytes[attempt] ?? 0) + n;
          },
          () =>
            runDispatchCheck(flags(), envOf(box), {
              onReload: (at) => {
                attempt = at;
              },
              beforeLock: (at) => {
                if (at !== 0) return;
                if (replaced) {
                  writeFileSync(join(box.home, "next"), next);
                  renameSync(join(box.home, "next"), archive);
                } else appendFileSync(ledger, lines(round({ run_id: "r-concurrent" })));
              },
            }),
        ),
      );
      assert.equal(out.status, "handled", JSON.stringify(out));
      assert.equal(attempt, 1);
      assert.ok((bytes[0] ?? 0) >= padding.length);
      if (replaced) assert.ok((bytes[1] ?? 0) >= next.length);
      else assert.ok((bytes[1] ?? 0) <= ANCHORS, `the retry read ${bytes[1]} archive bytes`);
    });
  });

void test("direct dispatch rereads a ledger created during its first scan", (t) => {
  withBox({ ledger: "" }, (box) => {
    const ledger = join(box.home, "ledger.jsonl");
    rmSync(ledger);
    writeFileSync(
      join(box.work, "seen.json"),
      JSON.stringify({
        providerInstanceId: "claude",
        model: "claude-opus-5-5",
        effort: "high",
        serviceTier: "default",
      }),
    );
    const args = [
      "--ref",
      ref,
      "--now",
      NOW,
      "--harness",
      "t3",
      "--observed",
      "seen.json",
      "--expected",
      "claude:claude-opus-5-5@high",
    ];
    const dispatch = () => runDispatchCheck(args, envOf(box));
    const open = fs.openSync;
    let first = true;
    t.mock.method(fs, "openSync", (...params: Parameters<typeof open>) => {
      if (first && params[0] === ledger) {
        first = false;
        try {
          return open(...params);
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
          assert.equal(dispatch().status, "handled");
          throw error;
        }
      }
      return open(...params);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const result = dispatch();
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(box.state()["home/ledger.jsonl"]?.trim().split("\n").length, 2);
  });
});
