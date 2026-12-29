import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { createDelivery } from "./deliver.ts";
import type { Reply } from "./github.ts";
import { addWatch, endWatch, readRecord, recordPath } from "./store.ts";

type Safety = NonNullable<ReturnType<Parameters<typeof createDelivery>[3]>>;

export const HEAD = "a".repeat(40);
export const START = Date.parse("2026-01-01T00:00:00Z");
export const registration = {
  repo: "o/r",
  pr: 1,
  head: HEAD,
  thread: "test-thread",
  labels: ["land"],
  inspect: "orch land-queue inspect 1",
};
export const pull = {
  number: 1,
  state: "open",
  merged: false,
  head: { sha: HEAD },
  labels: [],
  html_url: "https://github.com/o/r/pull/1",
  body: "untrusted PR description",
};
export const reply = (data: unknown = pull, status = 200): Reply => ({
  status,
  etag: "",
  error: "",
  pauseMs: undefined,
  body: JSON.stringify(data),
});

function makeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-queue-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = START + 60_000;
  const events: string[] = [];
  const messages: string[] = [];
  const f = {
    dir,
    events,
    messages,
    safety: { target: "clear", listener: "none", proof: null } as Safety | null,
    forge: (pr: number) => reply({ ...pull, number: pr }),
    accept: () => true,
    readSafety: (): Safety | null => f.safety,
    time: (value: number) => {
      clock = value;
    },
    register: (changes = {}) => addWatch(dir, { ...registration, ...changes }, START),
    end: (outcome = "dequeued", changes = {}, at = START) => {
      const watch = addWatch(dir, { ...registration, ...changes }, at);
      assert.equal(endWatch(dir, watch, { outcome, url: "" }, at), true);
      return watch;
    },
    record: (pr = 1) => readRecord(recordPath(dir, registration.repo, pr)),
  };
  const evaluator = () =>
    createDelivery(
      dir,
      {
        cancel: () => assert.fail("delivery does not own the transport"),
        get: (path, etag) => {
          assert.equal(etag, "");
          events.push("forge");
          const pr = Number(path.split("/").at(-1));
          assert.equal(path, `/repos/o/r/pulls/${pr}`);
          return Promise.resolve(f.forge(pr));
        },
      },
      () => clock,
      () => {
        events.push("safety");
        return f.readSafety();
      },
      (thread, message) => {
        assert.equal(thread, registration.thread);
        events.push("send");
        messages.push(message);
        return Promise.resolve(f.accept());
      },
    );
  return { ...f, f, run: evaluator(), evaluator };
}

export const fixture: (t: TestContext) => ReturnType<typeof makeFixture> = makeFixture;
