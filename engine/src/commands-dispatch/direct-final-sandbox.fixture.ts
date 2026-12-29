import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import type { Sandbox } from "./verdict-harness.process.test.ts";

// Where the `direct-final-*` sandboxes live, how Python runs in them and how their files compare.

const GIT_STATE = pythonRegex(String.raw`/\.git/(?:HEAD|config|packed-refs|refs/.*)$`);
const unreadable = "<unreadable>";
export const read = (path: string): string => {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return unreadable;
  }
};

/** Every file of the sandbox byte for byte, caches included, and Git's refs and configuration;
 * lock databases only by name and without the journal of a held lock, since taking a lock is no
 * write. */
export function snapshot(box: Sandbox): Record<string, string> {
  const base = join(box.home, "..");
  return Object.fromEntries(
    [box.home, box.work].flatMap((folder) =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !path.includes(".lock.sqlite-"))
        .filter((path) => !path.includes("/.git/") || GIT_STATE.test(path))
        .sort()
        .map((path) => [relative(base, path), path.includes(".lock.sqlite") ? "" : read(path)]),
    ),
  );
}

const KEY = pythonRegex('"idempotency_key":"([0-9a-f]{32})"', "gu");
const DIGEST = pythonRegex('"inputs":"[0-9a-f]{64}"', "gu");

/** Keys in order of first appearance: a key that two rows share keeps one label. */
function labelKeys(text: string): string {
  const labels = new Map<string, string>();
  return text.replaceAll(KEY, (_, key: string) => {
    const label = labels.get(key) ?? `K${labels.size}`;
    labels.set(key, label);
    return `"idempotency_key":"${label}"`;
  });
}

/** The files the twins must share: Git and lock contents and caches by name only, row keys by
 * their reuse pattern. A decision that names the sandbox's assets file hashes that path into the
 * gate's `inputs`, which then differs between the twins by the path alone. */
export function stateOf(box: Sandbox, namesPath = false): Record<string, string> {
  const base = join(box.home, "..");
  return Object.fromEntries(
    [box.home, box.work].flatMap((folder) =>
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !path.includes("/.git/") && !path.includes(".lock.sqlite-"))
        .sort()
        .map((path) => {
          if (path.endsWith(".sqlite") || path.endsWith("-cache.json"))
            return [relative(base, path), "present"];
          const text = labelKeys(read(path));
          return [relative(base, path), namesPath ? text.replaceAll(DIGEST, '"inputs":"D"') : text];
        }),
    ),
  );
}

/** Each row a call appends carries a key no other row has. */
export function requireFreshKeys(before: string, box: Sandbox, side: string): void {
  const after = read(join(box.home, "ledger.jsonl"));
  assert.ok(after.startsWith(before), `${side} rewrote the ledger`);
  const old = new Set([...before.matchAll(KEY)].map((match) => match[1]));
  const added = [...after.slice(before.length).matchAll(KEY)].map((match) => match[1]);
  assert.equal(new Set(added).size, added.length, `${side} reuses a key among its new rows`);
  for (const key of added) assert.ok(!old.has(key), `${side} reuses an earlier row's key`);
}

let root: string | undefined;
/** This process's sandbox folder, under `TMPDIR`. A watchdog in its own group removes it once this
 * process is gone, so a launcher that kills the test leaves nothing behind. */
export function sandboxRoot(): string {
  if (root !== undefined) return root;
  root = realpathSync(mkdtempSync(join(tmpdir(), "dc-final-claim-")));
  // The pause lets the contenders' own watchdogs stop whatever still writes there.
  const script = 'read -r _ || :; sleep 1; rm -rf -- "$1"';
  const watchdog = spawn("sh", ["-c", script, "sh", root], {
    stdio: ["pipe", "ignore", "ignore"],
    detached: true,
  });
  watchdog.unref();
  (watchdog.stdin as unknown as { unref: () => void }).unref();
  return root;
}

/** `orch.py`'s run of the call; a run that did not exit on its own proves nothing. */
export function python(box: Sandbox, args: string[]): ReturnType<Sandbox["python"]> {
  const run = box.python(args);
  const ended = `orch.py did not exit: signal ${run.signal}, ${run.error?.message}`;
  assert.ok(run.error === undefined && run.signal === null && run.status !== null, ended);
  return run;
}
