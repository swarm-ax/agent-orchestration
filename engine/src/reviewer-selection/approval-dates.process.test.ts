// Every reader of an approval date against `_timestamp`, `parse_time` and `_ts` of each Python on
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// this host.
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { followupApprovalAccess } from "../commands/assets/followups-approvals.ts";
import { probeTime } from "../commands/assets/probe-clock.ts";
import { approvalStamp } from "../commands/ops/check-approval-scopes.ts";
import { stampOf } from "../outcomes/dates.ts";
import { skillFile } from "../skill-dir.ts";
import { UNREADABLE } from "./approval-dates.fixture.ts";
import { approvalExpiry, parseTime } from "./quota.ts";

type YamlMap = Parameters<typeof followupApprovalAccess>[0];
type YamlValue = NonNullable<Parameters<typeof approvalExpiry>[0]>;
type Row = { text: string; reads: (minor: number) => boolean };
const on =
  (reads: Row["reads"]) =>
  (text: string): Row => ({ text, reads });
const all = on(() => true);
const none = on(() => false);
/** Python 3.14 alone rolls 24:00 over to the next day. */
const hour24 = on((minor) => minor >= 14);
/** Python 3.13 alone rejects a decimal point without digits. */
const barePoint = on((minor) => minor !== 13);

/** The probe window reader drops these, as no reset keeps an exhausted pool closed. */
const NO_WINDOW = ["2026-11-21T00:00:00.123456 +00:00", "20261121T00000012+00:00"];

const ROWS: Row[] = [
  ...UNREADABLE.map(none),
  // Offsets.
  all("2026-11-21T00:00:00Z"),
  all("2026-11-21T00:00:00-05:30"),
  all("2026-11-21T00:00:00+0200"),
  all("2026-11-21T00:00:00+02"),
  all("2026-11-21T00:00:00+23:59:59"),
  all("2026-11-21T00:00:00+02:00:30.5"),
  none("2026-11-21T00:00:00+24:00"),
  none("2026-11-21T00:00:00+2"),
  none("2026-11-21T00:00:00z"),
  none("2026-11-21T00:00:00ZZ"),
  none("2026-11-21T00:00:00 Z "),
  none("2026-11-21T00:00:00"),
  // Fractions.
  all("2026-11-21T00:00:00.5Z"),
  all("2026-11-21T00:00:00,123456+00:00"),
  all("2026-11-21T00:00:00.1234567+00:00"),
  barePoint("2026-11-21T00:00:00.+00:00"),
  // Ignored text before the offset.
  all("2026-11-21T00 +00:00"),
  all("2026-11-21T00:00:00 +00:00"),
  all("2026-11-21T00:00:00x+00:00"),
  all("2026-11-21T00:00:000+00:00"),
  ...NO_WINDOW.map(all),
  none("2026-11-21T00:00:00  +00:00"),
  none(" 2026-11-21T00:00:00+00:00"),
  none("2026-11-21T00:00:00+00:00\n"),
  // Separators, week dates and bare dates.
  all("2026-11-21 00:00:00Z"),
  all("2026-11-21é00:00:00Z"),
  all("2026-W48-1T00:00:00Z"),
  all("2026W48T00:00:00Z"),
  none("2026-11-21"),
  none("2026-11-21Z"),
  none("2026-11-21+00:00"),
  // Dates and times that do not exist.
  none("2026-02-30T00:00:00Z"),
  none("2026-13-01T00:00:00Z"),
  none("0000-11-21T00:00:00Z"),
  none("2026-W54-1T00:00:00Z"),
  none("2026-11-21T23:60:00Z"),
  none("2026-11-21T25:00:00Z"),
  none("2026-11-21T24:00:01Z"),
  hour24("2026-11-21T24:00:00Z"),
];

const DRIVER = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
from datetime import datetime, timedelta, timezone
import orch_core as core, orch_approvals as approvals
start, now = datetime(1970, 1, 1, tzinfo=timezone.utc), datetime(2026, 11, 20, tzinfo=timezone.utc)
micros = lambda at: None if at is None else (at - start) // timedelta(microseconds=1)
def approval(text):
    try: return micros(approvals._timestamp(core, text, "until"))
    except ValueError: return None
print(json.dumps([sys.version_info.minor, [
    [approval(t), micros(core.parse_time(t, now)), micros(core._ts({"ts": t}))]
    for t in json.load(sys.stdin)]]))
`;
type Read = number | null;

function pythons(): [number, [Read, Read, Read][]][] {
  const found = new Map<number, [Read, Read, Read][]>();
  for (const name of ["python3", "python3.12", "python3.13", "python3.14"]) {
    const run = spawnSync(name, ["-B", "-c", DRIVER, skillFile("scripts")], {
      input: JSON.stringify(ROWS.map((row) => row.text)),
      encoding: "utf8",
    });
    if (run.error !== undefined) continue;
    assert.equal(run.status, 0, run.stderr);
    const [minor, reads] = JSON.parse(run.stdout) as [number, [Read, Read, Read][]];
    found.set(minor, reads);
  }
  assert.ok(found.size > 0, "no Python found");
  return [...found];
}

const catalog: YamlMap = new Map<string, YamlValue>([
  [
    "models",
    [
      new Map<string, YamlValue>([
        ["id", "model-x"],
        ["cost", "emergency"],
      ]),
    ],
  ],
]);
/** Whether follow-ups take a grant dated `text` at `at` microseconds, by default before every row. */
function followupGrants(text: string, at = 0): boolean {
  const grant = new Map<string, YamlValue>([
    ["target", "model-x"],
    ["until", text],
  ]);
  const preferences = new Map<string, YamlValue>([["approved_emergency", [grant]]]);
  const access = followupApprovalAccess(
    new Map<string, YamlValue>([["preferences", preferences]]),
    catalog,
    { ms: at / 1000, offsetMinutes: 0 },
    (id) => id,
  );
  return access(
    new Map<string, YamlValue>([
      ["id", "model-x"],
      ["cost", "emergency"],
    ]),
    "pool",
  ).allowed;
}

type Reader = { read: (text: string) => number | undefined; python: 0 | 1 | 2 };
const micros = (ms: number | undefined) => (ms === undefined ? undefined : Math.round(ms * 1000));
const UTC = { ms: 0, offsetMinutes: 0 };
const READERS: Record<string, Reader> = {
  approvalExpiry: { read: (text) => micros(approvalExpiry(text)), python: 0 },
  approvalStamp: { read: (text) => Number(approvalStamp(text)?.micros ?? NaN), python: 0 },
  parseTime: { read: (text) => micros(parseTime(text, UTC)), python: 1 },
  probeTime: { read: (text) => Number(probeTime(text, 0)?.micros ?? NaN), python: 1 },
  stampOf: { read: stampOf, python: 2 },
};
const DEFERRED = Symbol("deferred");

function taken({ read }: Reader, text: string): number | null | typeof DEFERRED {
  try {
    const value = read(text);
    return value === undefined || Number.isNaN(value) ? null : value;
  } catch {
    return DEFERRED;
  }
}

const versions = pythons();

for (const [minor, reads] of versions)
  await test(`approval dates read as Python 3.${minor} reads them`, () => {
    for (const [index, { text, reads: expected }] of ROWS.entries()) {
      const label = `${JSON.stringify(text)} on Python 3.${minor}`;
      const python = reads[index] ?? assert.fail(label);
      assert.equal(python[0] !== null, expected(minor), label);
      const agreed = [12, 13, 14].every((one) => expected(one) === expected(minor));
      for (const [name, reader] of Object.entries(READERS)) {
        const value = taken(reader, text);
        if (name === "probeTime" && value === null && NO_WINDOW.includes(text)) continue;
        // Where supported versions disagree, a reader may follow any of them.
        if (value === DEFERRED || (!agreed && value === null)) continue;
        if (agreed || python[reader.python] !== null)
          assert.equal(value, python[reader.python], `${name}: ${label}`);
      }
      if (agreed) assert.equal(followupGrants(text), python[0] !== null, `follow-ups: ${label}`);
    }
  });

await test("version-dependent dates keep the answer each reader gave before", () => {
  const [late, point] = ["2026-11-21T24:00:00Z", "2026-11-21T00:00:00.+00:00"];
  assert.equal(approvalExpiry(late), Date.UTC(2026, 10, 22));
  assert.equal(approvalExpiry(point), Date.UTC(2026, 10, 21));
  assert.equal(taken(READERS.approvalStamp ?? assert.fail(), late), DEFERRED);
  assert.equal(approvalStamp(point)?.micros, BigInt(Date.UTC(2026, 10, 21)) * 1000n);
  assert.deepEqual([late, point].map(followupGrants), [false, true]);
});

/** The last microsecond at which follow-ups still take the grant is the one before its end. */
function followupEnd(text: string, end: number): void {
  assert.equal(followupGrants(text, end - 1), true, text);
  assert.equal(followupGrants(text, end), false, text);
}

await test("an offset under one second keeps the instant each reader gave before", () => {
  // Python 3.13 keeps the fraction; 3.12 and 3.14 read such an offset as UTC.
  const noon = Date.UTC(2028, 1, 29, 12) * 1000;
  const [ahead, behind] = [
    "2028-02-29T12:00:00+00:00:00.000001",
    "2028-02-29T12:00:00-00:00:00.500000",
  ];
  for (const text of [ahead, behind]) {
    assert.equal(micros(approvalExpiry(text)), noon, text);
    assert.equal(micros(parseTime(text, UTC)), noon, text);
    assert.equal(approvalStamp(text)?.micros, BigInt(noon), text);
  }
  followupEnd(ahead, noon - 1);
  followupEnd(behind, noon + 500_000);
  assert.equal(stampOf(ahead), noon - 1);
  assert.equal(stampOf(behind), noon + 500_000);
});

await test("hour 24 takes one ignored character after a full fraction", () => {
  const next = Date.UTC(2028, 2, 1);
  for (const ignored of ["é", " ", "𐀀"]) {
    const text = `2028-02-29T24:00:00.000000${ignored}Z`;
    assert.equal(approvalExpiry(text), next, text);
    assert.equal(parseTime(text, UTC), next, text);
    assert.equal(taken(READERS.approvalStamp ?? assert.fail(), text), null, text);
  }
});

await test("follow-up ages keep version-dependent spellings as they were", () => {
  const day = Date.UTC(2026, 10, 23) * 1000;
  assert.equal(stampOf("2026W48 24"), day + 86_400_000_000);
  assert.equal(stampOf("2026-11-23T00:00:00.Z"), day);
  assert.equal(stampOf("2026W48 00-00:00:00,5"), day + 500_000);
  for (const text of ["2026-W48T00.Z", "20261121T00,+0000", "20261121524", "2026W48T245Z"])
    assert.equal(stampOf(text), undefined, text);
});

const LONG_DATES = String.raw`
const { approvalExpiry, approvalInstant, parseTime } = await import("./quota.ts");
const { probeTime } = await import("../commands/assets/probe-clock.ts");
const { approvalStamp } = await import("../commands/ops/check-approval-scopes.ts");
const { stampOf } = await import("../outcomes/dates.ts");
const utc = { ms: 0, offsetMinutes: 0 };
const long = "1".repeat(200_000);
for (const [head, tail] of [
  ["2028-01-01T12:34:56.", "x"],
  ["2028-01-01T12:34:56.", " +"],
  ["2028-01-01T12:34:56.", "xZ"],
  ["2028-01-01T12:34:56+00:00:01.", "x"],
  ["20280101T123456", "x"],
  ["2028W01", "x"],
])
  for (const read of [approvalExpiry, approvalInstant, approvalStamp, stampOf,
    (text) => parseTime(text, utc), (text) => probeTime(text, 0)])
    try { read(head + long + tail); } catch {}
console.log("done");
`;

await test("a long date is read in linear time", () => {
  // A quadratic reader needs minutes here, and the deadline stops it.
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", LONG_DATES], {
    cwd: import.meta.dirname,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(run.signal, null, "the readers did not finish");
  assert.equal(run.stdout, "done\n", run.stderr);
});
