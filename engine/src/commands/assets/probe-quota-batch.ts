import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { floatRepr } from "../landing/forge/py-json.ts";
import * as store from "../ledger/store.ts";
import { skillVersion } from "../ops/usage-store.ts";
import { deferNow } from "../shared/result.ts";
import { historyTime, inUtcRange, probeTime } from "./probe-clock.ts";
import type { QuotaSampleRow } from "./probe-sample-helpers.ts";
import * as s from "./probe-sampler-common.ts";

const TAIL_BYTES = 256 * 1024;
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

type Reading = { stamp: bigint; used: number; reset: unknown };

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
    const stamp = historyTime(row.ts);
    if (stamp === undefined) continue;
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

function similar(old: Reading, used: number, reset: unknown, offsetMinutes: number): boolean {
  const delta = scaledDecimal(used) - scaledDecimal(old.used);
  const limit = 2n * 10n ** 324n;
  if (delta <= -limit || delta >= limit) return false;
  const left = probeTime(old.reset, offsetMinutes)?.micros;
  const right = probeTime(reset, offsetMinutes)?.micros;
  for (const value of [left, right])
    if (value !== undefined && !inUtcRange(value))
      deferNow("quota history reset outside UTC range");
  if (left === undefined || right === undefined) return left === right;
  return left - right <= 60_000_000n && right - left <= 60_000_000n;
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
  return store.escapeJsonAscii(line);
}

type Batch = (samples: readonly QuotaSampleRow[]) => (host_id: string) => string[];
export function sampleBatch(real: string, iso: string, min: number): Batch {
  const clock = probeTime(iso, 0);
  if (clock?.offset !== true || !inUtcRange(clock.micros))
    deferNow("quota sample clock needs Python");
  const { micros: stamp, seconds: ts } = clock;
  const offsetMinutes = clock.offsetMicros / 60_000_000;
  const skill_version = skillVersion();
  return (samples) => {
    const seen = min
      ? priorReadings(real, new Set(samples.map(scope)))
      : new Map<string, Reading>();
    const rows = samples.filter((sample) => {
      const key = scope(sample);
      const previous = seen.get(key);
      const age = previous ? stamp - previous.stamp : -1n;
      if (
        previous &&
        age >= 0n &&
        age < BigInt(min) * 60_000_000n &&
        similar(previous, sample.used_percent, sample.resets_at, offsetMinutes)
      )
        return false;
      seen.set(key, { stamp, used: sample.used_percent, reset: sample.resets_at });
      return true;
    });
    return (host_id) =>
      rows.map((sample) => {
        const seal = { host_id, idempotency_key: randomUUID().replaceAll("-", ""), skill_version };
        return eventLine({ event: "quota-sample", ts, ...sample, ...seal });
      });
  };
}
