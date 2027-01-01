import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { callerIso, callerOffset } from "./caller-zone.ts";
import { deferralReason } from "./result.ts";

const PATH = "/usr/bin:/bin";
// Python under each zone: the offset of every instant, or the whole time as isoformat prints it.
const ORACLE = `
import json, os, sys, time
from datetime import datetime, timezone
zones, instants = json.load(sys.stdin)
if zones is None:
    found = os.walk("/usr/share/zoneinfo")
    zones = [os.path.relpath(os.path.join(d, f), "/usr/share/zoneinfo") for d, _, fs in found for f in fs
             if not d.startswith(("/usr/share/zoneinfo/right", "/usr/share/zoneinfo/posix"))
             and open(os.path.join(d, f), "rb").read(4) == b"TZif"]
out = []
for zone in zones:
    os.environ.pop("TZ", None)
    if zone is not None: os.environ["TZ"] = zone
    time.tzset()
    out.append([zone, [datetime.fromtimestamp(s, timezone.utc).astimezone().isoformat() for s in instants]])
print(json.dumps(out))
`;

type Answers = [string | null, string[]][];

function python(zones: (string | null)[] | null, instants: number[], env = {}): Answers {
  const result = spawnSync("python3", ["-I", "-c", ORACLE], {
    input: JSON.stringify([zones, instants]),
    env: { PATH, ...env },
    encoding: "utf8",
    maxBuffer: 64 << 20,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Answers;
}

/** The worker's own zone must not decide the answer. */
function ownZone(t: TestContext): void {
  const prior = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  t.after(() => {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  });
}

function spyDate(t: TestContext) {
  const spy = t.mock.method(childProcess, "spawnSync");
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  return spy.mock;
}

const at = (iso: string): number => Date.parse(iso) / 1000;
const envOf = (zone: string | null) => (zone === null ? { PATH } : { PATH, TZ: zone });

function compare(answers: Answers, instants: number[], extra = {}): void {
  for (const [zone, expected] of answers)
    assert.deepEqual(
      instants.map((s) => callerIso({ ...envOf(zone), ...extra }, new Date(s * 1000))),
      expected,
      `TZ=${String(zone)}`,
    );
}

await test("common zones match Python without an external command", (t) => {
  ownZone(t);
  const instants = [
    at("2026-01-15T12:00:00Z"),
    at("2026-07-15T12:00:00Z"),
    // The last and first second around each New York change.
    at("2026-03-08T06:59:59Z"),
    at("2026-03-08T07:00:00Z"),
    at("2026-11-01T05:59:59Z"),
    at("2026-11-01T06:00:00Z"),
    at("2026-12-31T23:59:59Z"),
    at("2045-07-15T12:00:00Z"),
  ];
  const zones = [
    null,
    "",
    "UTC",
    "Etc/GMT+7",
    "America/New_York",
    "Asia/Kolkata",
    "AST4",
    "AST+04:30",
    "<+0330>-3:30",
    "EST5EDT,M3.2.0,M11.1.0",
    "EST5EDT4,M3.2.0/2,M11.1.0/2:00:00",
    "AEST-10AEDT,M10.1.0,M4.1.0/3",
    "<-02>2<-01>,M3.5.0/-1,M10.5.0/0",
    "America",
    "Invalid/Zone",
  ];
  const answers = python(zones, instants);
  const spy = spyDate(t);
  compare(answers, instants);
  assert.equal(spy.callCount(), 0);
});

await test("every installed zone matches Python around its changes and after its table", (t) => {
  ownZone(t);
  const instants: number[] = [];
  for (const year of [2026, 2027, 2050])
    for (let day = 0; day < 365; day += 13) instants.push(Date.UTC(year, 0, 1 + day, 1) / 1000);
  const answers = python(null, instants);
  assert.ok(answers.length > 300);
  const spy = spyDate(t);
  compare(answers, instants);
  assert.equal(spy.callCount(), 0);
});

await test("DST without rules matches Python on a host without its zone file", (t) => {
  ownZone(t);
  const dir = mkdtempSync(join(tmpdir(), "caller-zone-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const instants: number[] = [];
  for (let hour = 0; hour < 730 * 24; hour += 1) instants.push(Date.UTC(2026, 0, 1, hour) / 1000);
  const legacy = ["EST5EDT", "CST6CDT", "MST7MDT", "PST8PDT", "Invalid/Zone", "UTC", ""];
  const bare = ["CST6CDT9", "PST8PDT7:30", "NZST-12NZDT", "CET-1CEST-3", "<-03>3<-02>"];
  const empty = python([...legacy, ...bare], instants, { TZDIR: dir });
  // Outside the hours around a change, an installed posixrules file makes no difference.
  const seasons = [at("2026-01-15T12:00:00Z"), at("2026-07-15T12:00:00Z")];
  const installed = python([...legacy, ...bare], seasons);
  assert.equal(empty[0]?.[1][0]?.slice(19), "-05:00");
  const spy = spyDate(t);
  compare(empty, instants, { TZDIR: dir });
  compare(installed, seasons);
  assert.equal(spy.callCount(), 0);
});

await test("a custom folder is read, and other forms use date from PATH", (t) => {
  ownZone(t);
  const dir = mkdtempSync(join(tmpdir(), "caller-zone-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "Custom"));
  cpSync("/usr/share/zoneinfo/Asia/Kolkata", join(dir, "Custom/Zone"), { dereference: true });
  const instants = [at("2026-01-15T12:00:00Z"), at("2026-07-15T12:00:00Z")];
  const inFolder = python(["Custom/Zone", "America/New_York"], instants, { TZDIR: dir });
  const others = python([":America/New_York", "EST5EDT,J60,J300"], instants);
  const spy = spyDate(t);
  compare(inFolder, instants, { TZDIR: dir });
  assert.equal(spy.callCount(), 0);
  compare(others, instants, { PATH: undefined });
  assert.equal(spy.callCount(), 4);
  assert.ok(spy.calls.every((call) => call.arguments[0] === "date"));
});

await test("an offset with seconds or a failed date defers with its reason", (t) => {
  ownZone(t);
  const reason = (env: Record<string, string>): string | undefined => {
    try {
      callerOffset(env, new Date());
    } catch (error) {
      return deferralReason(error);
    }
    return undefined;
  };
  assert.equal(reason({ TZ: "AAA4:30:15" }), "UTC offset with seconds");
  const spy = t.mock.method(childProcess, "spawnSync", () => ({ status: null, stdout: "" }));
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(reason({ TZ: ":UTC" }), "the time zone needs Python");
});

const ENGINE = join(import.meta.dirname, "../../cli.ts");
const SCRIPT = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");

/** Offsets that `surface` and `status` record when the whole process runs in the zone. */
function recorded(t: TestContext, TZ: string, side: "ts" | "python"): string[] {
  const home = mkdtempSync(join(tmpdir(), "caller-zone-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const assets = join(home, "assets.yaml");
  writeFileSync(assets, "version: 1\nproviders:\n  - id: alpha\n", { mode: 0o600 });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TZ,
    LANG: "C.UTF-8",
    AO_HOST_ID: "zone-test",
    AO_OFFLINE: "1",
    AO_LEDGER_CACHE: "0",
    AO_ENGINE: side,
    ...(side === "ts" ? { AO_ALLOW_PYTHON: "0" } : { AO_NATIVE: "0" }),
    AGENT_ORCHESTRATION_ASSETS: assets,
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const run = (args: string[], status: number): void => {
    const [file, entry] = side === "ts" ? [process.execPath, ENGINE] : ["python3", SCRIPT];
    const result = spawnSync(file, [entry, ...args], {
      cwd: home,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
  };
  run(["surface", "--owner-steers"], 3);
  const row = JSON.parse(readFileSync(join(home, "ledger.jsonl"), "utf8")) as { ts: string };
  const offsets = [row.ts.slice(19)];
  for (const now of [[], ["--now", "2026-12-25T01:02:03"], ["--now", "2026-12-25"]]) {
    run(["status", "alpha", "low", ...now], 0);
    const text = readFileSync(assets, "utf8");
    const stamp = text.slice(text.indexOf("T", text.indexOf("status_updated")) - 10).slice(0, 25);
    // The wall clock differs between the two runs; an explicit time does not.
    offsets.push(now.length === 0 ? stamp.slice(19) : stamp);
  }
  return offsets;
}

for (const zone of ["CET-1CEST,M3.5.0,M10.5.0/3", "NZST-12NZDT,M9.5.0,M4.1.0/3", "IST-5:30"]) {
  await test(`a process that runs in ${zone} itself matches Python`, (t) => {
    const instants = [at("2026-01-15T12:00:00Z"), at("2026-07-15T12:00:00Z")];
    const code = `
      const { callerIso } = await import(${JSON.stringify(import.meta.resolve("./caller-zone.ts"))});
      const dates = ${JSON.stringify(instants)}.map((s) => new Date(s * 1000));
      console.log(JSON.stringify(dates.map((date) => callerIso(process.env, date))));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      env: { PATH, TZ: zone },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual([[zone, JSON.parse(child.stdout)]], python([zone], instants));

    const engine = recorded(t, zone, "ts");
    assert.deepEqual(engine, recorded(t, zone, "python"));
    assert.equal(engine[2]?.startsWith("2026-12-25T01:02:03+"), true, engine[2]);
  });
}
