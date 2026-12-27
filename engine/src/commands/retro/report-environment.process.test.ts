// What `retro-check` may not answer because of its caller's terminal or time zone, and a row whose
// repository is an empty name. Python 3.14 colours argparse's refusals, and Node has zone rules of
// its own, so days are counted in UTC only.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test, { mock } from "node:test";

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

/** Twenty rows the day before `now` in UTC, at an earlier clock time; in Havana two days before. */
const DAYS: Host = {
  ...ledger(line({ event: "note", ts: "2027-01-14T04:30:00Z" }).repeat(20)),
  now: "2027-01-15T05:15:00Z",
};
const DROP = "ledger: daily total drop for app: 20 -> 0 at the same cutoff";
/** Runs `body` in a process whose `TZ` is `zone`, as the caller's; without one, `TZ` is unset. */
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

for (const zone of ["UTC", "Etc/UTC", "Etc/UCT", "Etc/Universal", "Etc/Zulu"])
  await inZone(zone, () => answers([[`daily counts in TZ=${zone}`, FULL, DAYS, DROP]]));
for (const zone of [
  "America/Bogota",
  "America/Havana",
  "America//Havana",
  "EST5EDT,M3.2.0,M11.1.0",
  "GMT",
  // Only the exact spelling of a name of UTC counts.
  "",
  "utc",
  "UTC/",
  "UTC0",
  ":UTC",
  "./UTC",
  "Etc//UTC",
  "right/UTC",
  "/usr/share/zoneinfo/UTC",
])
  await inZone(zone, () => defers([[`daily counts in TZ=${zone}`, FULL, DAYS, ZONED]]));

/** Runs `body` without `TZ`, or in `zone`, on a system whose `/etc/localtime` is the file `real`, or is missing. */
async function onSystem(
  real: string | undefined,
  body: () => Promise<void>,
  zone?: string,
): Promise<void> {
  const { existsSync, realpathSync } = fs;
  const own = (path: unknown): boolean => path === "/etc/localtime";
  mock.method(fs, "existsSync", (path: string) =>
    own(path) ? real !== undefined : existsSync(path),
  );
  mock.method(fs, "realpathSync", (path: string, ...rest: []) =>
    own(path) ? real : realpathSync(path, ...rest),
  );
  syncBuiltinESMExports();
  try {
    await inZone(zone, body);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}

// A running retro counts no days, so Python answers alike in this host's own zone.
if (binary === "") {
  for (const zone of ["UTC", "Etc/UTC"])
    await onSystem(`/usr/share/zoneinfo/${zone}`, () =>
      answers([[`the system zone ${zone}`, APP, ledger(LIVE), RUNNING]]),
    );
  // A `TZ` that is set but empty is no unset one.
  await onSystem(
    "/usr/share/zoneinfo/UTC",
    () => defers([["an empty TZ on a system in UTC", APP, ledger(LIVE), ZONED]]),
    "",
  );
  for (const real of [
    "/usr/share/zoneinfo/America/Havana",
    "/usr/share/zoneinfo/right/UTC",
    "/opt/zoneinfo/UTC",
    // A copy of a zone's file has no name.
    "/etc/localtime",
    undefined,
  ])
    await onSystem(real, () =>
      defers([[`the system zone of ${real ?? "no file"}`, APP, ledger(LIVE), ZONED]]),
    );
}
