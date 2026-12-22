import assert from "node:assert/strict";
import test from "node:test";

import { parseListenUri, readCall } from "./resources.ts";

await test("listen URIs parse into their kind and decoded segments", () => {
  assert.deepEqual(parseListenUri("orch://fleet/exceptions"), { kind: "fleet", parts: [] });
  assert.deepEqual(parseListenUri("orch://plans/o%2Fr/queue"), {
    kind: "plans",
    parts: ["o/r", "queue"],
  });
  assert.deepEqual(parseListenUri("orch://gates/repo/%23624"), {
    kind: "gates",
    parts: ["repo", "#624"],
  });
  for (const uri of [
    "orch://guides/review",
    "orch://fleet/exceptions/x",
    "orch://plans/o/r/queue",
    "orch://plans/o/%00",
    "orch://plans/o/",
    "orch://leases/%E0%A4%A",
    "orch://leases/a b",
    "orch://leases",
    "file:///etc/passwd",
  ])
    assert.equal(parseListenUri(uri), undefined, uri);
});

await test("only paths-free segments map to a read; leases are listen-only", () => {
  assert.equal(readCall("orch://guides/review"), undefined);
  assert.deepEqual(readCall("orch://fleet/exceptions"), {
    args: { op: "board", exceptions: true },
  });
  assert.ok("refusal" in (readCall("orch://leases/o%2Fr") ?? { args: {} }));
  for (const uri of [
    "orch://plans/o/..",
    "orch://plans/o/.",
    "orch://plans/o/a%2Fb",
    "orch://plans/..%2Fx/a",
    "orch://plans/o%2F/a",
    "orch://gates/o/a%2F..",
    "orch://gates/o/%2E%2E",
  ]) {
    assert.equal(parseListenUri(uri), undefined, uri);
    assert.ok("refusal" in (readCall(uri) ?? { args: {} }), uri);
  }
  assert.equal(readCall("file:///etc/passwd"), undefined);
  assert.deepEqual(readCall("orch://gates/o%2Fr/pr-1"), {
    args: { op: "history", ref: "pr-1", extra: ["--gates", "--repo=o/r"] },
  });
});
