import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { NODE_SLICES } from "../../src/slice-router/router.ts";
import { isSliceBNative } from "../../src/slice-router/slice-b-native.ts";

type Row = { args: string[]; expect: string };
type Gap = { args: string[]; reason: string; owner: string };
const src = (path: string): string =>
  readFileSync(new URL(`../../src/${path}`, import.meta.url), "utf8");
const shape = (name: string): string => src(`slice-router/host-shape/${name}.json`);
const readRows = (): Row[] => JSON.parse(shape("must-answer")) as Row[];
const readGaps = (): Gap[] => JSON.parse(shape("native-gaps")) as Gap[];

// Fail closed if the native wiring changes shape. Runtime-only deferrals remain the binary test's job.
function commands(file: string, name: string): string[] {
  const match = new RegExp(`export const ${name} = \\[(.*?)\\] as const;`, "su").exec(src(file));
  assert.ok(match, `inspect the native wiring in ${file}`);
  return [...(match[1] ?? "").matchAll(/"([^"]+)"/gu)].map((entry) => entry[1] ?? "");
}
const native = src("native.ts");
const wire = src("slice-router/wire-native.ts");
assert.match(native, /main\(runNativePorted, true\)/u);
assert.match(native, /process\.argv\[2\] === "discover"/u);
assert.match(wire, /a\.isSliceA\(command\)/u);
assert.match(wire, /b\.isSliceBNative\(command, argv\)/u);
assert.match(wire, /c\.isSliceCNative\(command\)/u);
assert.match(src("slice-router/slice-c-native.ts"), /isSliceC as isSliceCNative/u);
assert.match(
  src("slice-router/slice-a.ts"),
  /\bSLICE_A_COMMANDS\b[^;]*from "\.\/slice-commands\.ts";/u,
);
assert.match(
  src("slice-router/slice-c.ts"),
  /\bSLICE_C_COMMANDS\b[^;]*from "\.\/slice-c-base\.ts";/u,
);
assert.match(
  src("slice-router/slice-c-base.ts"),
  /\bSLICE_C_COMMANDS\b[^;]*from "\.\/slice-commands\.ts";/u,
);
for (const [file, name] of [
  ["slice-a.ts", "SLICE_A_COMMANDS"],
  ["slice-c.ts", "SLICE_C_COMMANDS"],
]) {
  assert.ok(
    src(`slice-router/${file}`).includes(
      `for (const name of ${name}) if (name === command) return true;`,
    ),
  );
}
const wiredCommands = new Set([
  "discover",
  "hook",
  ...commands("slice-router/slice-commands.ts", "SLICE_A_COMMANDS"),
  ...commands("slice-router/slice-commands.ts", "SLICE_C_COMMANDS"),
]);

function problems(rows: readonly Row[], gaps: readonly Gap[]): string[] {
  const handled = rows.filter((row) => row.expect.startsWith("handled"));
  assert.ok(handled.length > 0, "must-answer must contain at least one handled row");
  const listed = new Set(gaps.map((gap) => JSON.stringify(gap.args)));
  const keys = new Set(handled.map((row) => JSON.stringify(row.args)));
  const missing = handled
    .filter(({ args }) => {
      const command = args[0] ?? "";
      const wired =
        isSliceBNative(command, args.slice(1)) ||
        (wiredCommands.has(command) && !NODE_SLICES.includes(command));
      return !wired && !listed.has(JSON.stringify(args));
    })
    .map((row) => `missing gap: ${JSON.stringify(row.args)}`);
  return [
    ...missing,
    ...gaps
      .filter((gap) => !keys.has(JSON.stringify(gap.args)))
      .map((gap) => `gap is not a handled row: ${JSON.stringify(gap.args)}`),
  ];
}

void test("known native wiring and gap rows stay consistent", () => {
  assert.deepEqual(problems(readRows(), readGaps()), []);
});

void test("a new handled form excluded from native needs a gap", () => {
  const row = { args: ["review-round", "--new-form"], expect: "handled" };
  assert.deepEqual(problems([...readRows(), row], readGaps()), [
    'missing gap: ["review-round","--new-form"]',
  ]);
});

void test("empty must-answer rows fail", () => {
  assert.throws(() => problems([], []), /handled row/u);
  assert.throws(
    () => problems([{ args: ["review-round"], expect: "deferred: guard" }], []),
    /handled row/u,
  );
});

void test("unwired commands need gaps and gaps need handled rows", () => {
  const row = { args: ["unwired-command"], expect: "handled: refusal" };
  const gap = { args: row.args, reason: "not wired", owner: "test" };
  assert.deepEqual(problems([row], []), ['missing gap: ["unwired-command"]']);
  assert.deepEqual(problems([row], [gap]), []);
  assert.deepEqual(problems([{ args: ["discover"], expect: "handled" }], [gap]), [
    'gap is not a handled row: ["unwired-command"]',
  ]);
});
