import assert from "node:assert/strict";
import test from "node:test";

import { parseNow } from "./item-meta.ts";
import type { PlansEnv } from "./plan-file.ts";

// `parseNow` without `--now`: `local` is `datetime.now(timezone.utc).astimezone()` written with
// `isoformat(timespec="microseconds")`, the host's wall time in its own offset at the instant
// `stamp` names. Node reads a changed `process.env.TZ` on the next date call.
const ZONES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["UTC", ["+00:00"]],
  ["Asia/Kolkata", ["+05:30"]],
  ["America/St_Johns", ["-03:30", "-02:30"]],
];

for (const [zone, offsets] of ZONES)
  await test(`the local time without --now in ${zone}`, () => {
    const before = process.env.TZ;
    process.env.TZ = zone;
    try {
      const { stamp, local } = parseNow(undefined, { env: { TZ: zone } } as unknown as PlansEnv);
      assert.ok(offsets.includes(local.slice(-6)), local);
      assert.equal(local.length, "2026-02-03T04:05:06.123000+00:00".length, local);
      assert.equal(local.slice(23, 26), "000", local);
      assert.ok(Math.abs(Date.parse(local) - Date.parse(stamp)) < 1000, `${local} ${stamp}`);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
