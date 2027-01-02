import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import fc from "fast-check";

import { runWithoutPython } from "../shared/standalone.ts";
import { precheckLandBeforeWrite } from "./entry-p9b.ts";
import * as ld from "./entry.ts";
import * as nr from "./node-reviews.ts";

const TEMP = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p9b-diff-")));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const COMMIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  LC_ALL: "C.UTF-8",
};
const READ_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: TEMP,
  GIT_CONFIG_NOSYSTEM: "1",
  LC_ALL: "C.UTF-8",
};

function makeRepo(name: string): { repo: string; base: string; head: string } {
  const repo = join(TEMP, name, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const res = spawnSync("git", args, { cwd: repo, env: COMMIT_ENV, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://github.com/org/demo.git");
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app.ts"), "export const v = 2;\n");
  git("add", ".");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  return { repo, base, head };
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v !== "";
const isTelemetryEvent = (e: unknown): boolean =>
  e === "usage" || e === "gate" || e === "quota-sample";

function oracleReviewRow(
  raw: ReturnType<typeof nr.readLedger>[number][1],
  ref: string,
  base: string | undefined,
  head: string | undefined,
): string | null {
  const rowRef = raw.get("ref");
  const rowBase = raw.get("base");
  if (rowRef !== ref || !isNonEmptyStr(rowBase) || raw.get("dirty") !== false)
    return "alt-unbound-dirty";
  for (const field of nr.deferredFields) if (raw.has(field)) return "review " + field;
  const cross =
    rowBase !== base ||
    raw.get("head") !== head ||
    isNonEmptyStr(raw.get("delta_from")) ||
    raw.has("resolves");
  return cross && !isNonEmptyStr(raw.get("run_id")) ? "cross-range" : null;
}

function oracleSameRef(
  rawRef: unknown,
  ref: string,
  targetKey: string | null,
  targetNum: string | null,
): boolean {
  if (typeof rawRef !== "string") return false;
  if (rawRef === ref || (targetKey !== null && nr.ledgerRefKey(rawRef) === targetKey)) return true;
  return targetNum !== null && ld.prNum(rawRef) === targetNum;
}

function oracleRow(
  raw: ReturnType<typeof nr.readLedger>[number][1],
  ref: string,
  targetKey: string | null,
  targetNum: string | null,
  parsedRef: ReturnType<typeof ld.parseForgeItem>,
  base: string | undefined,
  head: string | undefined,
): string | null {
  const event = raw.get("event");
  if (event === "identity-correction" && !nr.withoutPython()) return "identity-correction";
  if (isTelemetryEvent(event) || event === "friction") return null;
  const rowRef = raw.get("ref");
  if (!oracleSameRef(rowRef, ref, targetKey, targetNum)) return null;
  if (event === "review-cap" && rowRef !== ref) return "review-cap label";
  if (event === "scope") return "scope event";
  if (
    (event === "implementation" || event === "select") &&
    (parsedRef === undefined || rowRef !== ref)
  )
    return "scope event";
  return event === "review-round" ? oracleReviewRow(raw, ref, base, head) : null;
}

function unfilteredOracle(
  path: string,
  ref: string,
  record: Readonly<Record<string, unknown>>,
): string | null {
  const targetKey = nr.ledgerRefKey(ref);
  const parsedRef = ld.parseForgeItem(ref);
  const targetNum = ld.prNum(parsedRef?.itemId ?? ref);
  const base = typeof record.base === "string" ? record.base : undefined;
  const head = typeof record.head === "string" ? record.head : undefined;
  let entries;
  try {
    entries = nr.readLedger(path);
  } catch {
    return null;
  }
  for (const [, raw] of entries) {
    const why = oracleRow(raw, ref, targetKey, targetNum, parsedRef, base, head);
    if (why !== null) return why;
  }
  return null;
}

function runPrecheck(
  repo: string,
  path: string,
  ref: string,
  record: Readonly<Record<string, unknown>>,
): string | null {
  try {
    precheckLandBeforeWrite(
      { a: { target: ref }, path, repoDir: repo, ref, record, assets: new Map() },
      { cwd: repo, env: READ_ENV },
    );
    return null;
  } catch (err) {
    if (err instanceof Error && err.constructor.name === "Defer") return err.message;
    throw err;
  }
}

void test("precheckLandBeforeWrite matches unfiltered oracle across all event/ref/field cases", () => {
  const { repo, base, head } = makeRepo("matrix");
  const ref = "github.com/org/demo#42";
  const record = { base, head };
  const otherBase = "a".repeat(40);
  const otherHead = "b".repeat(40);
  const cleanReview = {
    event: "review-round",
    ref,
    base,
    head,
    dirty: false,
    run_id: "r1",
  };
  const noise = [
    { event: "usage", ref, dirty: true },
    { event: "gate", ref, dirty: true },
    { event: "quota-sample", ref },
    { event: "friction", ref },
    { event: "complete", ref: "PR-42" },
    { event: "self-review", ref: "#42" },
    { event: "select-receipt", ref: "PR-42" },
    { event: "dispatch-check", ref: "#42" },
    { event: "review-round", ref: "github.com/org/demo#99", dirty: true },
    { event: "review-round", ref: 42, dirty: true },
  ];

  const cases: {
    readonly name: string;
    readonly ref?: string;
    readonly archives?: readonly string[];
    readonly active: string;
    readonly expected: string | null;
  }[] = [
    {
      name: "noise plus exact clean review-round",
      active: [...noise, cleanReview].map((r) => JSON.stringify(r)).join("\n") + "\n",
      expected: null,
    },
    {
      name: "identity-correction defers regardless of ref",
      active:
        [...noise, { event: "identity-correction", ref: "github.com/org/other#1" }]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
      expected: "identity-correction",
    },
    {
      name: "review-cap exact ref does not defer",
      active: JSON.stringify({ event: "review-cap", ref }) + "\n",
      expected: null,
    },
    {
      name: "review-cap alternate PR-N label defers",
      active: JSON.stringify({ event: "review-cap", ref: "PR-42" }) + "\n",
      expected: "review-cap label",
    },
    {
      name: "review-cap flattened ledgerRefKey form defers",
      active: JSON.stringify({ event: "review-cap", ref: "github.com-org-demo#42" }) + "\n",
      expected: "review-cap label",
    },
    {
      name: "review-cap unrelated URL form does not match sameLandRef",
      active:
        JSON.stringify({ event: "review-cap", ref: "https://github.com/org/demo/pull/42" }) + "\n",
      expected: null,
    },
    {
      name: "scope event on exact ref defers",
      active: JSON.stringify({ event: "scope", ref }) + "\n",
      expected: "scope event",
    },
    {
      name: "scope event on #N alias defers",
      active: JSON.stringify({ event: "scope", ref: "#42" }) + "\n",
      expected: "scope event",
    },
    {
      name: "implementation exact forge ref passes",
      active: JSON.stringify({ event: "implementation", ref }) + "\n",
      expected: null,
    },
    {
      name: "select exact forge ref passes",
      active: JSON.stringify({ event: "select", ref }) + "\n",
      expected: null,
    },
    {
      name: "implementation alternate label defers scope event",
      active: JSON.stringify({ event: "implementation", ref: "PR-42" }) + "\n",
      expected: "scope event",
    },
    {
      name: "select on non-forge plain ref defers scope event",
      ref: "PR-42",
      active: JSON.stringify({ event: "select", ref: "PR-42" }) + "\n",
      expected: "scope event",
    },
    {
      name: "review-round alternate ref defers alt-unbound-dirty",
      active: JSON.stringify({ ...cleanReview, ref: "#42" }) + "\n",
      expected: "alt-unbound-dirty",
    },
    {
      name: "review-round missing base defers alt-unbound-dirty",
      active: JSON.stringify({ event: "review-round", ref, head, dirty: false }) + "\n",
      expected: "alt-unbound-dirty",
    },
    {
      name: "review-round dirty=true defers alt-unbound-dirty",
      active: JSON.stringify({ ...cleanReview, dirty: true }) + "\n",
      expected: "alt-unbound-dirty",
    },
    {
      name: "review-round missing dirty defers alt-unbound-dirty",
      active: JSON.stringify({ event: "review-round", ref, base, head, run_id: "r1" }) + "\n",
      expected: "alt-unbound-dirty",
    },
    ...nr.deferredFields.map((field) => ({
      name: `review-round with deferred field ${field}`,
      active: JSON.stringify({ ...cleanReview, [field]: "v" }) + "\n",
      expected: `review ${field}`,
    })),
    {
      name: "cross-range base mismatch without run_id defers",
      active:
        JSON.stringify({ event: "review-round", ref, base: otherBase, head, dirty: false }) + "\n",
      expected: "cross-range",
    },
    {
      name: "cross-range head mismatch without run_id defers",
      active:
        JSON.stringify({ event: "review-round", ref, base, head: otherHead, dirty: false }) + "\n",
      expected: "cross-range",
    },
    {
      name: "cross-range delta_from without run_id defers",
      active:
        JSON.stringify({
          event: "review-round",
          ref,
          base,
          head,
          dirty: false,
          delta_from: otherBase,
        }) + "\n",
      expected: "cross-range",
    },
    {
      name: "cross-range resolves without run_id defers",
      active:
        JSON.stringify({ event: "review-round", ref, base, head, dirty: false, resolves: [] }) +
        "\n",
      expected: "cross-range",
    },
    {
      name: "cross-range with string run_id passes",
      active:
        JSON.stringify({
          event: "review-round",
          ref,
          base: otherBase,
          head: otherHead,
          dirty: false,
          run_id: "r-cross",
        }) + "\n",
      expected: null,
    },
    {
      name: "escaped unicode event key/value is still caught",
      active: `{"\\u0065vent":"review\\u002dround","ref":${JSON.stringify(ref)},"base":${JSON.stringify(base)},"head":${JSON.stringify(head)},"dirty":true}\n`,
      expected: "alt-unbound-dirty",
    },
    {
      name: "malformed line is skipped in lax mode and subsequent row is caught",
      active: `{not valid json\n${JSON.stringify({ event: "scope", ref })}\n`,
      expected: "scope event",
    },
    {
      name: "archive order preserved: first defer in archive 1 wins over active",
      archives: [
        JSON.stringify({ event: "usage", n: 1 }) +
          "\n" +
          JSON.stringify({ event: "review-cap", ref: "PR-42" }) +
          "\n",
        JSON.stringify({ event: "scope", ref }) + "\n",
      ],
      active: JSON.stringify({ ...cleanReview, dirty: true }) + "\n",
      expected: "review-cap label",
    },
    {
      name: "bare CR causes reader error swallowed by precheck",
      active: `${JSON.stringify({ event: "scope", ref })}\r{"event":"usage"}\n`,
      expected: null,
    },
    {
      name: "unselected usage duplicate key after scope row matches unfiltered reader",
      active: `${JSON.stringify({ event: "scope", ref })}\n{"event":"usage","x":1,"x":2}\n`,
      expected: null,
    },
    {
      name: "unselected usage integer beyond MAX_SAFE_INTEGER after scope row matches unfiltered reader",
      active: `${JSON.stringify({ event: "scope", ref })}\n{"event":"usage","n":9007199254740993}\n`,
      expected: null,
    },
    {
      name: "unselected usage nested duplicate key after scope row matches unfiltered reader",
      active: `${JSON.stringify({ event: "scope", ref })}\n{"event":"usage","m":{"a":1,"a":2}}\n`,
      expected: null,
    },
    {
      name: "unselected usage deep nesting after scope row matches unfiltered reader",
      active: `${JSON.stringify({ event: "scope", ref })}\n{"event":"usage","a":${"[".repeat(205)}${"]".repeat(205)}}\n`,
      expected: null,
    },
    {
      name: "non-dict array with integer beyond MAX_SAFE_INTEGER matches unfiltered reader",
      active: `${JSON.stringify({ event: "scope", ref })}\n[9007199254740993]\n`,
      expected: null,
    },
    {
      name: "non-dict array with duplicate key is skipped and scope row still defers",
      active: `${JSON.stringify({ event: "scope", ref })}\n[{"x":1,"x":2}]\n`,
      expected: "scope event",
    },
  ];

  for (const [i, c] of cases.entries()) {
    const caseDir = join(TEMP, `case-${i}`);
    mkdirSync(caseDir, { recursive: true });
    const ledger = join(caseDir, "ledger.jsonl");
    if (c.archives !== undefined) {
      for (const [j, content] of c.archives.entries()) {
        const suffix = String(j + 1).padStart(16, "0");
        writeFileSync(`${ledger}.archive-${suffix}`, content);
      }
    }
    writeFileSync(ledger, c.active);
    const targetRef = c.ref ?? ref;
    const expectedOracle = unfilteredOracle(ledger, targetRef, record);
    const actual = runPrecheck(repo, ledger, targetRef, record);
    assert.equal(actual, expectedOracle, `oracle mismatch on ${c.name}`);
    assert.equal(actual, c.expected, `expected mismatch on ${c.name}`);
  }
});

void test("F1 regression: unselected usage duplicate key and >MAX_SAFE_INTEGER match unfiltered reader", async (t) => {
  const { repo, base, head } = makeRepo("f1-unselected-decoder-errors");
  const ref = "github.com/org/demo#42";
  const record = { base, head };
  const scopeRow = JSON.stringify({ event: "scope", ref });
  const fixtures: readonly (readonly [string, string])[] = [
    ["usage-dup-key", `${scopeRow}\n{"event":"usage","x":1,"x":2}\n`],
    ["usage-unsafe-int", `${scopeRow}\n{"event":"usage","n":9007199254740993}\n`],
  ];
  for (const [label, content] of fixtures) {
    await t.test(label, () => {
      const dir = join(TEMP, `f1-${label}`);
      mkdirSync(dir, { recursive: true });
      const ledger = join(dir, "ledger.jsonl");
      writeFileSync(ledger, content);
      const expected = unfilteredOracle(ledger, ref, record);
      const actual = runPrecheck(repo, ledger, ref, record);
      assert.equal(expected, null, `${label}: oracle should swallow decoder error`);
      assert.equal(actual, expected, `${label}: filtered precheck diverged from unfiltered oracle`);
    });
  }
});

void test("identity-correction does not defer inside runWithoutPython", () => {
  const { repo, base, head } = makeRepo("without-python");
  const ref = "github.com/org/demo#42";
  const ledger = join(TEMP, "without-python", "ledger.jsonl");
  writeFileSync(
    ledger,
    JSON.stringify({ event: "identity-correction", ref: "github.com/org/other#1" }) + "\n",
  );
  runWithoutPython(() => {
    const actual = runPrecheck(repo, ledger, ref, { base, head });
    const expected = unfilteredOracle(ledger, ref, { base, head });
    assert.equal(actual, null);
    assert.equal(actual, expected);
  });
});

void test("property differential: filtered precheck matches unfiltered oracle over generated histories", () => {
  const { repo, base, head } = makeRepo("prop-diff");
  const otherBase = "c".repeat(40);
  const otherHead = "d".repeat(40);
  const targetRefArb = fc.constantFrom("github.com/org/demo#42", "PR-42");
  const rowRefArb = fc.constantFrom(
    "github.com/org/demo#42",
    "github.com-org-demo#42",
    "PR-42",
    "#42",
    "github.com/org/demo#99",
    "PR-99",
    42,
    null,
  );
  const eventArb = fc.constantFrom(
    "usage",
    "gate",
    "quota-sample",
    "friction",
    "complete",
    "self-review",
    "identity-correction",
    "review-cap",
    "scope",
    "implementation",
    "select",
    "review-round",
  );
  const rowArb = fc
    .record({
      event: eventArb,
      ref: rowRefArb,
      base: fc.constantFrom(base, otherBase, "", undefined),
      head: fc.constantFrom(head, otherHead, undefined),
      dirty: fc.constantFrom(false, true, undefined),
      run_id: fc.constantFrom("r-1", "", undefined),
      delta_from: fc.constantFrom(otherBase, undefined),
      resolves: fc.constantFrom([] as string[], undefined),
      deferred: fc.constantFrom(undefined, ...nr.deferredFields),
      escaped: fc.boolean(),
    })
    .map((r) => {
      const obj: Record<string, unknown> = { event: r.event };
      if (r.ref !== null) obj.ref = r.ref;
      if (r.base !== undefined) obj.base = r.base;
      if (r.head !== undefined) obj.head = r.head;
      if (r.dirty !== undefined) obj.dirty = r.dirty;
      if (r.run_id !== undefined) obj.run_id = r.run_id;
      if (r.delta_from !== undefined) obj.delta_from = r.delta_from;
      if (r.resolves !== undefined) obj.resolves = r.resolves;
      if (r.deferred !== undefined) obj[r.deferred] = "x";
      const line = JSON.stringify(obj);
      return r.escaped ? line.replace('"event"', '"\\u0065vent"') : line;
    });

  let run = 0;
  fc.assert(
    fc.property(
      targetRefArb,
      fc.boolean(),
      fc.array(rowArb, { maxLength: 6 }),
      fc.array(rowArb, { maxLength: 6 }),
      (targetRef, withoutPy, archiveRows, activeRows) => {
        const caseDir = join(TEMP, `prop-${run++}`);
        mkdirSync(caseDir, { recursive: true });
        const ledger = join(caseDir, "ledger.jsonl");
        if (archiveRows.length > 0)
          writeFileSync(`${ledger}.archive-0000000000000001`, archiveRows.join("\n") + "\n");
        writeFileSync(ledger, activeRows.length > 0 ? activeRows.join("\n") + "\n" : "");
        const check = () => {
          const expected = unfilteredOracle(ledger, targetRef, { base, head });
          const actual = runPrecheck(repo, ledger, targetRef, { base, head });
          assert.equal(actual, expected);
        };
        if (withoutPy) runWithoutPython(check);
        else check();
      },
    ),
    { numRuns: 100 },
  );
});
