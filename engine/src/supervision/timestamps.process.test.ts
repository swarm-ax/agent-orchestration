// parseInstant against Python `_ts` (orch_ledger_fields.py), with and without require_offset.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseInstant } from "./text.ts";

const scripts = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/", import.meta.url),
);

const STAMPS = [
  "2026-11-20T19:00:00Z",
  "2026-11-20T19:00:00.123456789Z",
  "2026-11-20T19:00:00.1234567Z",
  "2026-11-20T19:00:00+0000",
  "2026-11-20T19:00:00.123+0530",
  "2026-11-20T19:00:00+25:00",
  "2026-11-20T19:00:00+2400",
  "2026-11-20T19:00:00-24:00",
  "2026-11-20T19:00:00+23:59",
  "2026-11-20T19:00:00-23:59",
  "2026-11-20T19:00:00+23:59:59.999999",
  "2026-11-20T19:00:00+05:30:15",
  "2026-11-20T19:00:00+05",
  "2026-11-20T19:00:00+05:3",
  "2026-11-20T19:00:00+5:30",
  "2026-11-20T19:00:00-00:00",
  "2026-11-20T19:00:00+00:00:00",
  "2026-11-20t19:00:00Z",
  "2026-11-20t19:00:00z",
  "2026-11-20T19:00:00z",
  "2026-11-20 19:00:00Z",
  "2026-11-20x19:00:00Z",
  "2026-11-20T19:00:00 Z",
  "2026-11-20T19:00:00 +00:00",
  "2026-11-20T19:00:00  Z",
  "2026-11-20T19:00:00+00:00 ",
  "2026-11-20T19:00:00ZZ",
  "2026-11-20T19:00:00",
  "2026-11-20",
  "2026-11-20T19:00Z",
  "2026-11-20T19Z",
  "2026-11-20T1900Z",
  "2026-11-20T190000.5Z",
  "2026-11-20T19:0000Z",
  "2026-11-20T1900:00Z",
  "20261120T190000Z",
  "2026-1120T19:00Z",
  "2026-11-20T19:00:00,5Z",
  "2026-11-20T19:00:00.Z",
  "2026-11-20T19:00:00.+00:00",
  "2026-11-20T24:00:00Z",
  "2026-11-20T24:00Z",
  "2026-11-20T24:00:00.1Z",
  "2026-11-20T19:00:60Z",
  "2026-02-29T00:00:00Z",
  "2028-02-29T00:00:00Z",
  "2026-13-01T00:00:00Z",
  "0001-01-01T00:00:00Z",
  "٢٠٢٦-11-20T19:00:00Z",
  "yesterday",
];

const PROBE = `
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_ledger_fields as f
rows = []
for value in json.loads(sys.stdin.read()):
    loose = f._ts({"ts": value})
    rows.append([loose.isoformat() if loose else None, f._ts({"ts": value}, require_offset=True) is not None])
print(json.dumps(rows))
`;

void test("parseInstant matches Python _ts on the timestamp table", () => {
  const result = spawnSync("python3", ["-I", "-c", PROBE, scripts], {
    input: JSON.stringify(STAMPS),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const python = JSON.parse(result.stdout) as [string | null, boolean][];
  const ours = STAMPS.map((stamp) => {
    const instant = parseInstant(stamp);
    return [instant?.iso ?? null, instant?.offset === true];
  });
  assert.deepEqual(
    Object.fromEntries(STAMPS.map((stamp, index) => [stamp, ours[index]])),
    Object.fromEntries(STAMPS.map((stamp, index) => [stamp, python[index]])),
  );
});
