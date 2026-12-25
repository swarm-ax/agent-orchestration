import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { defaultStatePrefixes, fold } from "../../plan-catalog/states.ts";
import { scanPlan, viewPlan } from "./plan-file.ts";
import { isClosed, itemsLayout, OWNER, stateKind } from "./table.ts";

const UNREAD_MESSAGE = pythonRegex("plan holds text Python may read differently");
const NON_REGULAR_MESSAGE = pythonRegex(
  "Expected a regular Markdown file|plan is not a plain file|ELOOP|too many",
  "i",
);

// Differential parity for `scanPlan` on BMP classes outside `opaqueText`'s hardcoded ranges:
// math symbols (`Sm`), other letters (`Lo`, e.g. Arabic) and decimal digits (`Nd`, e.g. Arabic-Indic).
// Characters where Python's `re.I`, `strip()` or `splitlines()` diverge from the engine keep deferring,
// and `viewPlan` (used by editors and printers) stays strict.

const ROOT = new URL("../../../../", import.meta.url).pathname;
const SCRIPTS = join(ROOT, "skills/agent-orchestration/scripts");
const FOLDED = fold(defaultStatePrefixes);

const planText = (rows: readonly string[], prose = ""): string =>
  [
    "# Plan",
    prose,
    "## Current state",
    "Owner thread: t-1",
    "",
    "| ID | Item | State | PR / issue | Needs owner | Note | After | Updated |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");

type RowSummary = {
  id: string;
  state: string;
  kind: string | null;
  owner: string;
  needs: boolean | null;
  cells: string[];
  line: number;
  wide: boolean;
};

type PlanSummary = {
  closed: boolean;
  span: [number, number] | null;
  rows: RowSummary[];
};

function pyRead(path: string): PlanSummary {
  const code = `
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_plans
class Core:
    pass
options = {"state_prefixes": json.loads(sys.argv[3])}
plan = orch_plans._read_plan(Core(), sys.argv[2], strict=True)
layout = plan["layout"]
rows = []
for row in (layout["rows"] if layout else []):
    rows.append({
        "id": row["id"],
        "state": row["state"],
        "kind": orch_plans._state_kind(row["state"], options),
        "owner": row["owner"],
        "needs": row["needs"],
        "cells": row["cells"],
        "line": row["line"],
        "wide": row["wide"],
    })
print(json.dumps({
    "closed": plan["closed"],
    "span": list(plan["span"]) if plan["span"] is not None else None,
    "rows": rows,
}))
`;
  const out = execFileSync(
    "python3",
    ["-c", code, SCRIPTS, path, JSON.stringify(defaultStatePrefixes)],
    { encoding: "utf8" },
  );
  return JSON.parse(out) as PlanSummary;
}

function tsRead(path: string): PlanSummary {
  const plan = scanPlan(path);
  const layout = itemsLayout(plan);
  return {
    closed: isClosed(plan),
    span: plan.span === undefined ? null : [plan.span[0], plan.span[1]],
    rows: (layout?.rows ?? []).map((row) => {
      const ownerMatch = row.wide ? OWNER.exec(row.owner) : null;
      return {
        id: row.id,
        state: row.state,
        kind: stateKind(row.state, FOLDED) ?? null,
        owner: row.owner,
        needs: ownerMatch === null ? null : ownerMatch[1] === undefined,
        cells: row.cells,
        line: row.line,
        wide: row.wide,
      };
    }),
  };
}

function withPlan(text: string, run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-scan-plan-"));
  try {
    const path = join(dir, "plan.md");
    writeFileSync(path, text, "utf8");
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ADMITTED: ReadonlyArray<{ name: string; text: string }> = [
  {
    name: "BMP math symbol Sm (U+207B superscript minus)",
    text: planText(
      ["| a | item \u207b note | pending | #7 | no | x\u207by |  |  |"],
      "prose \u207b",
    ),
  },
  {
    name: "BMP Arabic Lo letters in prose and table cells",
    text: planText(
      [
        "| a | \u0627\u0628\u062d\u0631\u0639\u0644\u0645 | pending\u0627 | #7 | no | \u0645 |  |  |",
      ],
      "note \u0627\u0628",
    ),
  },
  {
    name: "BMP Arabic-Indic Nd digits (U+0660..U+0668) in prose and table cells",
    text: planText(
      [
        "| a | \u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668 | pending\u0663 | #7 | no | \u0665 |  |  |",
      ],
      "digits \u0660\u0661\u0662",
    ),
  },
  {
    name: "BMP Extended Arabic-Indic Nd digit (U+06F0) in table cell",
    text: planText(["| a | v\u06f0 | open\u06f0 | #7 | no | \u06f0 |  |  |"]),
  },
  {
    name: "BMP Sm, Lo and Nd combined with state boundary and owner yes",
    text: planText([
      "| a | \u0627\u0660\u207b | pending \u0627 | #7 | yes: pick\u207b | \u0661\u06f0 |  |  |",
      "| b | \u0628 | done | #8 | no | \u062d |  |  |",
    ]),
  },
];

for (const spec of ADMITTED) {
  await test(`scanPlan matches Python for ${spec.name}`, () => {
    withPlan(spec.text, (path) => {
      assert.deepEqual(tsRead(path), pyRead(path));
    });
  });
}

await test("viewPlan still defers on newly admitted scanPlan classes", () => {
  for (const ch of ["\u207b", "\u0627", "\u0660", "\u06f0"]) {
    withPlan(planText([`| a | item ${ch} | pending | #7 | no |  |  |  |`]), (path) => {
      assert.throws(() => viewPlan(path), UNREAD_MESSAGE);
    });
  }
});

const STILL_DEFER: ReadonlyArray<{ name: string; ch: string; cell?: string }> = [
  { name: "U+0130 latin capital I with dot above (re.I)", ch: "\u0130" },
  { name: "U+0131 latin small dotless i (re.I)", ch: "\u0131" },
  {
    name: "U+017F latin small long s (re.I matches s in yes)",
    ch: "\u017f",
    cell: "ye\u017f: pick",
  },
  { name: "U+1E9E latin capital sharp s (excluded gap)", ch: "\u1e9e" },
  { name: "U+212A kelvin sign (re.I matches k)", ch: "\u212a" },
  { name: "U+2028 line separator (splitlines/strip)", ch: "\u2028" },
  { name: "U+2029 paragraph separator (splitlines/strip)", ch: "\u2029" },
  { name: "U+0295 latin letter pharyngeal voiced fricative (Ll in Python 3.14)", ch: "\u0295" },
  { name: "U+088F arabic letter assigned after Unicode 16 (Cn in Python 3.14)", ch: "\u088f" },
  { name: "U+0C5C telugu letter assigned after Unicode 16 (Cn in Python 3.14)", ch: "\u0c5c" },
  { name: "U+0CDC kannada letter assigned after Unicode 16 (Cn in Python 3.14)", ch: "\u0cdc" },
  { name: "U+0870 arabic letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u0870" },
  { name: "U+088E arabic letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u088e" },
  { name: "U+08B5 arabic letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u08b5" },
  { name: "U+08C8 arabic letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u08c8" },
  { name: "U+0C5D telugu letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u0c5d" },
  { name: "U+0CDD kannada letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u0cdd" },
  { name: "U+170D tagalog letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u170d" },
  { name: "U+171F tagalog letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u171f" },
  { name: "U+1B4C balinese letter assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u1b4c" },
  { name: "U+9FFD CJK ideograph assigned in Unicode 14 (Cn in Python 3.10)", ch: "\u9ffd" },
];

for (const spec of STILL_DEFER) {
  await test(`scanPlan still defers on ${spec.name}`, () => {
    const owner = spec.cell ?? "no";
    withPlan(planText([`| a | item ${spec.ch} | pending | #7 | ${owner} |  |  |  |`]), (path) => {
      assert.throws(() => scanPlan(path), UNREAD_MESSAGE);
    });
  });
}

await test("scanPlan admits no BMP code point outside opaqueText that Python disagrees with", () => {
  const py = execFileSync(
    "python3",
    [
      "-c",
      `
import json, re, unicodedata
ascii_i = re.compile(r"[a-zA-Z0-9_]", re.I)
bad = []
for cp in range(0x80, 0x10000):
    if 0xD800 <= cp <= 0xDFFF or cp == 0xFE0F:
        continue
    ch = chr(cp)
    cat = unicodedata.category(ch)
    if cat in ("So", "No"):
        continue
    if cat in ("Lo", "Nd", "Sm"):
        w = bool(re.fullmatch(r"\\w", ch))
        d = bool(re.fullmatch(r"\\d", ch))
        s = bool(re.fullmatch(r"\\s", ch))
        ok = (
            not s
            and not ch.isspace()
            and ch.lower() == ch
            and ch.upper() == ch
            and ch.casefold() == ch
            and ch.strip() == ch
            and len(("a" + ch + "b").splitlines()) == 1
            and not ascii_i.fullmatch(ch)
            and (
                (cat == "Sm" and not w and not d and not ch.isalnum())
                or (cat == "Lo" and w and not d and ch.isalnum())
                or (cat == "Nd" and w and d and ch.isalnum())
            )
        )
        if ok:
            continue
    bad.append(cp)
print(json.dumps(bad))
`,
    ],
    { encoding: "utf8" },
  );
  const bad = JSON.parse(py) as number[];
  const dir = mkdtempSync(join(tmpdir(), "ao-scan-sweep-"));
  const path = join(dir, "plan.md");
  try {
    const baseAdmitted = pythonRegex(String.raw`^[\p{So}\p{No}\ufe0f]$`, "u");
    const admitted: string[] = [];
    for (const cp of bad) {
      const ch = String.fromCodePoint(cp);
      if (baseAdmitted.test(ch)) continue;
      writeFileSync(path, ch, "utf8");
      let inView = true;
      try {
        viewPlan(path);
      } catch {
        inView = false;
      }
      if (inView) continue;
      try {
        scanPlan(path);
        admitted.push(`U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
      } catch {
        // Expected: scanPlan rejects this code point.
      }
    }
    assert.deepEqual(admitted, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("scanPlan still defers on a symlinked plan", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-scan-link-"));
  try {
    const real = join(dir, "real.md");
    const link = join(dir, "link.md");
    writeFileSync(real, planText(["| a | item | pending | #7 | no |  |  |  |"]), "utf8");
    symlinkSync(real, link);
    assert.throws(() => scanPlan(link), NON_REGULAR_MESSAGE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
