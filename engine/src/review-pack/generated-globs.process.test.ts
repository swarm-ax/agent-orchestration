import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { isGeneratedOrLockfile } from "./sieve-heuristics.ts";

const heuristics = new URL("./sieve-heuristics.ts", import.meta.url).href;
const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));

// The backtracking regex matcher that the linear one replaced, kept as the differential oracle.
const REGEX_META = "^$.*+?()[]{}|\\";
function oracle(glob: string): RegExp {
  let source = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] ?? "";
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i++;
      }
    } else if (ch === "*") source += "[^/]*";
    else if (ch === "?") source += "[^/]";
    else source += REGEX_META.includes(ch) ? `\\${ch}` : ch;
  }
  return pythonRegex(`${source}$`, "i");
}

function words(alphabet: readonly string[], max: number): string[] {
  const out = [""];
  let start = 0;
  for (let length = 0; length < max; length++) {
    const end = out.length;
    for (let i = start; i < end; i++) for (const char of alphabet) out.push(`${out[i]}${char}`);
    start = end;
  }
  return out;
}

// Pattern symbols make `*`, `**`, `**/` and `?`; paths add case and a newline, which Python's `$`
// accepts at the very end and `.` (inside `**`) never matches.
const patternAlphabet = ["a", "b", "/", ".", "*", "?"];
const pathAlphabet = ["a", "b", "A", "/", ".", "\n"];

void test("the generated-glob matcher agrees with the regex matcher on every corpus pair", () => {
  const agree = (glob: string, regex: RegExp, path: string) => {
    if (isGeneratedOrLockfile(path, [glob]) !== regex.test(path))
      assert.fail(`matcher and regex disagree on ${JSON.stringify([glob, path])}`);
  };
  // Every pattern up to 4 symbols against every path up to 3, and the reverse, then seeded random
  // pairs up to 8 symbols each.
  const extraGlobs = ["K", "ſ", "😀*", "\uD83D*", "\uD83D"];
  const extraPaths = ["k", "S", "😀x", "\uD83D\uDE00", "\uD83D"];
  for (const [globLength, pathLength] of [
    [4, 3],
    [3, 4],
  ] as const) {
    const paths = [...words(pathAlphabet, pathLength), ...extraPaths];
    for (const glob of [...words(patternAlphabet, globLength), ...extraGlobs]) {
      const regex = oracle(glob);
      for (const path of paths) agree(glob, regex, path);
    }
  }
  let seed = 617;
  const random = (alphabet: readonly string[]) => {
    let out = "";
    seed = (seed * 48_271) % 2_147_483_647;
    for (let length = seed % 9; length > 0; length--) {
      seed = (seed * 48_271) % 2_147_483_647;
      out += alphabet[seed % alphabet.length] ?? "";
    }
    return out;
  };
  for (let pair = 0; pair < 20_000; pair++) {
    const glob = random(patternAlphabet);
    agree(glob, oracle(glob), random(pathAlphabet));
  }
});

void test("the generated-glob matcher stays fast on backtracking worst cases", () => {
  const cases = [
    ["*a*a*a*a*a*a*a*a*a*a*b", "a".repeat(300)],
    ["**/*/**/*/**/*/**/*/x", Array.from({ length: 40 }, () => "a").join("/")],
    ["?*?*?*?*?*?*?*?*z", "a".repeat(300)],
  ];
  // A child process, so a backtracking matcher fails at the timeout instead of hanging the run.
  const script = `const { isGeneratedOrLockfile } = await import(${JSON.stringify(heuristics)});
const runs = JSON.parse(process.env.GLOB_CASES).map(([glob, path]) => {
  const start = performance.now();
  const matched = isGeneratedOrLockfile(path, [glob]);
  return { matched, ms: performance.now() - start };
});
console.log(JSON.stringify(runs));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    encoding: "utf8",
    env: { ...process.env, GLOB_CASES: JSON.stringify(cases) },
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(result.status, 0, `${String(result.signal)} ${result.stderr}`);
  const runs = JSON.parse(result.stdout) as { matched: boolean; ms: number }[];
  for (const [index, run] of runs.entries()) {
    assert.equal(run.matched, false, cases[index]?.[0]);
    assert.ok(run.ms < 200, `${cases[index]?.[0]}: ${run.ms} ms`);
  }
});

void test("review-pack --generated-globs finishes on a backtracking worst case", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orch-generated-globs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const diff = join(root, "change.diff");
  const files = Array.from({ length: 8 }, (_, index) => `${"a".repeat(300)}${index}.ts`);
  writeFileSync(
    diff,
    files
      .map((path) =>
        [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1,2 @@"]
          .concat([" const original = 1;", "+debugger;", ""])
          .join("\n"),
      )
      .join(""),
  );
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "review-pack",
      "--diff",
      diff,
      "--generated-globs",
      "*a*a*a*a*a*a*a*a*a*a*b",
      "--sieve-only",
      "--json",
    ],
    { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(result.status, 1, `${String(result.signal)} ${result.stderr}`);
  const sieve = JSON.parse(result.stdout) as { blockers: { file?: string }[] };
  assert.deepEqual(new Set(sieve.blockers.map(({ file }) => file)), new Set(files));
});
