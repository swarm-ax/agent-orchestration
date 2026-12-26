import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { floatRepr } from "../landing/forge/py-json.ts";
import * as store from "../ledger/store.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { deferNow, deferralReason } from "../shared/result.ts";
import type { QuotaSampleRow } from "./probe-sample-helpers.ts";
import * as s from "./probe-sampler-common.ts";

const TAIL_BYTES = 256 * 1024;
const ZONE = pythonRegex(String.raw`(?:Z|([+-][0-9]{2}):([0-9]{2}))\Z`);
const TIME_ONLY = pythonRegex(String.raw`^\d{4}-\d{2}-\d{2}\Z`);
const WEEK_DATE = pythonRegex(String.raw`^\d{4}-?W\d{2}`);

function tail(path: string): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("quota history needs a regular ledger");
    const offset = Math.max(0, stat.size - TAIL_BYTES - 1);
    const buf = Buffer.alloc(stat.size - offset);
    const data = buf.subarray(0, readSync(fd, buf, 0, buf.length, offset));
    const boundary = data.indexOf(10);
    return offset ? data.subarray(boundary < 0 ? data.length : boundary + 1) : data;
  } finally {
    closeSync(fd);
  }
}

const scope = (row: s.ProbeConfig): string =>
  JSON.stringify([row.provider, row.group, row.window, row.informational === true]);

function timestamp(raw: unknown): number | undefined {
  if (typeof raw !== "string" || raw !== raw.trim()) return undefined;
  if (WEEK_DATE.test(raw)) deferNow("quota history ISO week date needs Python");
  return s.sampleTime(TIME_ONLY.test(raw) ? `${raw}T00:00:00` : raw, { ms: 0, offsetMinutes: 0 });
}

type Reading = { stamp: number; used: number; reset: unknown };

function priorReadings(path: string, pending: Set<string>): Map<string, Reading> {
  const found = new Map<string, Reading>();
  const data = tail(path);
  for (let end = data.length; end > 0 && pending.size > 0;) {
    const split = data.lastIndexOf(10, end - 1);
    const line = data.subarray(split + 1, end);
    end = split;
    if (!isUtf8(line)) continue;
    const row = s.readJson(line.toString("utf8"));
    if (!s.isRecord(row) || row.event !== "quota-sample") continue;
    const used = row.used_percent;
    if (typeof used !== "number" || !(used >= 0 && used <= 100)) continue;
    const key = scope(row);
    if (!pending.has(key)) continue;
    const stamp = timestamp(row.ts);
    if (stamp === undefined || Number.isNaN(stamp)) continue;
    found.set(key, { stamp, used, reset: row.resets_at });
    pending.delete(key);
  }
  return found;
}

function scaledDecimal(value: number): bigint {
  const [coefficient = "", exponent = "0"] = value.toExponential().split("e");
  const point = coefficient.indexOf(".");
  const places = point < 0 ? 0 : coefficient.length - point - 1;
  return BigInt(coefficient.replace(".", "")) * 10n ** BigInt(324 + Number(exponent) - places);
}

function similar(old: Reading, used: number, reset: unknown, now: s.ProbeNow): boolean {
  const delta = scaledDecimal(used) - scaledDecimal(old.used);
  const limit = 2n * 10n ** 324n;
  if (delta <= -limit || delta >= limit) return false;
  const [left, right] = [s.sampleTime(old.reset, now), s.sampleTime(reset, now)];
  if (Number.isNaN(left) || Number.isNaN(right)) deferNow("quota history reset outside UTC range");
  return left === right || Math.abs((left ?? Infinity) - (right ?? Infinity)) <= 60_000;
}

function eventLine(event: object): string {
  const fields = Object.entries(event).map(([key, value]: [string, unknown]) => {
    const encoded =
      typeof value === "number" && (!Number.isInteger(value) || Object.is(value, -0))
        ? floatRepr(value)
        : JSON.stringify(value);
    return `${JSON.stringify(key)}:${encoded}`;
  });
  const line = `{${fields.join(",")}}\n`;
  let ascii = "";
  for (let i = 0; i < line.length; i++) {
    const unit = line.charCodeAt(i);
    ascii += unit < 0x7f ? line.charAt(i) : `\\u${unit.toString(16).padStart(4, "0")}`;
  }
  return ascii;
}

function prepareSamples(
  ledger: string,
  samples: readonly QuotaSampleRow[],
  iso: string,
  min: number,
  env: s.Env = process.env,
) {
  const [stamp, zone] = [timestamp(iso), ZONE.exec(iso)];
  if (stamp === undefined || Number.isNaN(stamp) || zone === null)
    deferNow("quota sample clock needs Python");
  const [, hours = "+00", minutes = "00"] = zone;
  const offsetMinutes = Number(hours) * 60 + (hours.startsWith("-") ? -1 : 1) * Number(minutes);
  const now = { ms: stamp, offsetMinutes };
  const ts = zone[0] === "Z" ? iso.slice(0, -1) + "+00:00" : iso;
  const real = store.ledgerPath(ledger, true);
  store.appendPreflight(real);
  if (
    existsSync(real.slice(0, real.lastIndexOf("/")) || "/") &&
    (store.rolledUp(real) || store.hasOddArchive(real))
  )
    deferNow("quota history archive needs Python");
  const [version, host] = [skillVersion(), store.prepareHostId(env)];
  if (
    host.value === undefined &&
    (process.env.PATH ?? "/bin:/usr/bin").split(":").some((dir) => !dir.startsWith("/"))
  )
    deferNow("quota history host identity needs an absolute PATH");
  const pending = () => {
    store.ledgerPath(real, true);
    const seen = min
      ? priorReadings(real, new Set(samples.map(scope)))
      : new Map<string, Reading>();
    return samples.filter((sample) => {
      const key = scope(sample);
      const previous = seen.get(key);
      const age = stamp - (previous?.stamp ?? Infinity);
      if (
        previous &&
        age >= 0 &&
        age < min * 60_000 &&
        similar(previous, sample.used_percent, sample.resets_at, now)
      )
        return false;
      seen.set(key, { stamp, used: sample.used_percent, reset: sample.resets_at });
      return true;
    });
  };
  return { real, pending, host, version, ts };
}

export function preflightQuotaSamples(
  ledger: string,
  samples: readonly QuotaSampleRow[],
  iso: string,
  min: number,
  env: s.Env,
): void {
  prepareSamples(ledger, samples, iso, min, env).pending();
}

export function appendQuotaSamples(
  ledger: string,
  samples: readonly QuotaSampleRow[],
  iso: string,
  min: number,
  env: s.Env = process.env,
): void {
  if (samples.length === 0) return;
  const { real, pending, host, version, ts } = prepareSamples(ledger, samples, iso, min, env);
  store.prepareLedgerDir(real);
  const linesOf = () => {
    const rows = pending();
    const [host_id, skill_version] = [host.ensure(), version];
    return rows.map((sample) => {
      const seal = { host_id, idempotency_key: randomUUID().replaceAll("-", ""), skill_version };
      return eventLine({ event: "quota-sample", ts, ...sample, ...seal });
    });
  };
  let failure: unknown;
  const prepare = () => {
    try {
      return linesOf();
    } catch (error) {
      failure = error;
      throw error;
    }
  };
  const ok = store.appendBestEffort(real, prepare, store.ROTATE_BYTES);
  if (deferralReason(failure) !== undefined) throw failure;
  if (!ok) throw new Error("quota history could not be saved");
}
