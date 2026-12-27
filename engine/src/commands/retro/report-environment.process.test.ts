// What `retro-check` may not answer because of its caller's terminal or time zone, and a row whose
// repository is an empty name. Python 3.14 colours argparse's refusals, and Node reads a POSIX rule
// in `TZ` in its own way.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runRetroUpstream } from "./entry.ts";
import {
  answers,
  APP,
  binary,
  type Case,
  defers,
  FULL,
  type Host,
  ledger,
  line,
  LIVE,
  RUNNING,
} from "./report-harness.process.test.ts";

type Vars = Record<string, string>;
const COLOURED = "argparse may colour this refusal";
const ZONED = "TZ needs Python's zone rules";

/** The calls argparse refuses for want of `--repo`; the harness adds `--now` to all but the first. */
const REFUSED: [name: string, args: string[], host: Host][] = [
  ["no flags", [], { now: false }],
  ["--full", ["--full"], ledger(LIVE)],
  ["--repo-dir", ["--repo-dir", "gone"], ledger(LIVE)],
];
const refused = (env: Vars): Case[] =>
  REFUSED.map(([name, args, host]) => [
    `${name} without --repo under ${JSON.stringify(env)}`,
    args,
    { ...host, env },
    COLOURED,
  ]);

for (const [name, args, host] of REFUSED)
  await answers([[`${name} without --repo, to a pipe`, args, host, ""]]);
await answers([
  ["an empty FORCE_COLOR", ["--full"], { ...ledger(LIVE), env: { FORCE_COLOR: "" } }, ""],
  // Only argparse colours its text.
  ["a report under FORCE_COLOR", APP, { ...ledger(LIVE), env: { FORCE_COLOR: "1" } }, RUNNING],
  [
    "the script's own refusal under FORCE_COLOR",
    [...APP, "--repo-dir", "gone"],
    { ...ledger(LIVE), env: { FORCE_COLOR: "1" } },
    "action: pass an existing checkout with --repo-dir",
  ],
]);
await defers([
  ...refused({ FORCE_COLOR: "1" }),
  // NO_COLOR and a dumb terminal are not modelled: they only make colour less likely.
  ...refused({ FORCE_COLOR: "1", NO_COLOR: "1", TERM: "dumb" }),
  // The rule of the output's encoding hands over any variable of Python that is not known quiet.
  ...["0", "1"].map((value): Case => [
    `--full without --repo under PYTHON_COLORS=${value}`,
    ["--full"],
    { ...ledger(LIVE), env: { PYTHON_COLORS: value } },
    "Python output is not UTF-8",
  ]),
  ["a row of an empty name", APP, ledger(line({ repo: "" })), "repository name needs Python"],
]);

if (binary === "")
  for (const stream of ["stdout", "stderr"] as const)
    void test(`retro-check hands argparse's refusal over when ${stream} is a terminal`, () => {
      const own = Object.getOwnPropertyDescriptor(process[stream], "isTTY");
      Object.defineProperty(process[stream], "isTTY", { configurable: true, value: true });
      try {
        for (const [name, args] of REFUSED)
          assert.deepEqual(
            runRetroUpstream("retro-check", args, {
              cwd: "/nonexistent",
              assetsPath: "/nonexistent/assets.yaml",
              env: { LANG: "C.UTF-8" },
            }),
            { status: "defer", reason: COLOURED },
            name,
          );
      } finally {
        if (own === undefined) Reflect.deleteProperty(process[stream], "isTTY");
        else Object.defineProperty(process[stream], "isTTY", own);
      }
    });

/** Twenty rows, of the day before `now` and earlier in it only in a zone five hours behind UTC. */
const DAYS: Host = {
  ...ledger(line({ event: "complete", ts: "2026-05-16T05:15:00Z" }).repeat(20)),
  now: "2026-05-18T04:30:00Z",
};
const DROP = "ledger: daily total drop for app: 20 -> 0 at the same cutoff";
const NONE = pythonRegex("^friction: ");
/** Runs `body` in a process of zone `zone`, as the caller's; without one, `TZ` is unset. */
async function inZone(zone: string | undefined, body: () => Promise<void>): Promise<void> {
  const own = process.env.TZ;
  const set = (value: string | undefined): void => {
    if (value === undefined) delete process.env.TZ;
    else process.env.TZ = value;
  };
  set(zone);
  try {
    await body();
  } finally {
    set(own);
  }
}
const installed = (zone: string): boolean =>
  spawnSync("test", ["-e", `/usr/share/zoneinfo/${zone}`]).status === 0;

for (const [zone, text] of [
  // This host's own zone: either answer.
  [undefined, pythonRegex("^(?:ledger|friction): ")],
  ["UTC", NONE],
  ["America/New_York", NONE],
  ["America/Bogota", DROP],
  ["America/Argentina/Buenos_Aires", NONE],
  ["Etc/GMT+5", DROP],
  // A folder of zones is no zone to either: UTC.
  ["America/Argentina", NONE],
] as const)
  if (zone === undefined || installed(zone))
    await inZone(zone, () => answers([[`daily counts in ${zone ?? "no TZ"}`, FULL, DAYS, text]]));
for (const zone of [
  "EST5EDT,M3.2.0,M11.1.0",
  "CET-1CEST",
  "<+03>-3",
  "EST5",
  "",
  ":America/New_York",
  "/usr/share/zoneinfo/America/New_York",
  "right/America/New_York",
  // One word but `UTC`: Node keeps summer time all year in this one.
  "Eire",
  // Its rules changed in tzdata 2026f, which Node 26.15 does not have.
  "America/Havana",
  // No such zone is installed, so Python counts in UTC.
  "America/Nowhere",
])
  await inZone(zone, () => defers([[`daily counts in TZ=${zone}`, FULL, DAYS, ZONED]]));
