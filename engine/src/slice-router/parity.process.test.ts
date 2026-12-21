import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { resolveSlices } from "./entry.ts";

const resolver = new URL(
  "../../../skills/agent-orchestration/scripts/orch_slice_resolver.py",
  import.meta.url,
).pathname;

interface Request {
  overrides: unknown;
  nodeSlices: string[];
  nativeAvailable: boolean;
  slices: string[];
}

const SLICES = ["A", "B", "C"];
const REQUESTS: Request[] = [
  { overrides: undefined, nodeSlices: [], nativeAvailable: true, slices: SLICES },
  { overrides: {}, nodeSlices: [], nativeAvailable: true, slices: SLICES },
  { overrides: { A: "node" }, nodeSlices: [], nativeAvailable: true, slices: SLICES },
  { overrides: { A: "native" }, nodeSlices: ["A"], nativeAvailable: true, slices: SLICES },
  { overrides: { A: "native" }, nodeSlices: [], nativeAvailable: false, slices: SLICES },
  {
    overrides: { unknown: "node", C: "bad", B: "native", A: "node", "it's": "node", "q\\": 1 },
    nodeSlices: ["B"],
    nativeAvailable: true,
    slices: SLICES,
  },
  { overrides: ["node"], nodeSlices: [], nativeAvailable: true, slices: SLICES },
  { overrides: "node", nodeSlices: [], nativeAvailable: true, slices: SLICES },
  { overrides: null, nodeSlices: [], nativeAvailable: true, slices: ["hook probe"] },
];

void test("resolveSlices matches the Python dry-run resolver", () => {
  for (const request of REQUESTS) {
    const runtime = request.overrides === undefined ? {} : { slice_overrides: request.overrides };
    const input = JSON.stringify({
      assets: { preferences: { runtime } },
      node_slices: request.nodeSlices,
      native_available: request.nativeAvailable,
      slices: request.slices,
    });
    const python = spawnSync("python3", ["-E", "-s", resolver], { input, encoding: "utf8" });
    assert.equal(python.status, 0, python.stderr);
    const expected: unknown = JSON.parse(python.stdout);
    const actual = resolveSlices(
      request.overrides,
      request.nodeSlices,
      request.nativeAvailable,
      request.slices,
    );
    assert.deepEqual(actual, expected, input);
  }
});
