// Shared fixtures for the qualifying-review and cap-update differentials: a catalog with a local
// overlay (families, aliases, spellings two ids share, an unrated and a familyless model), the
// spellings a row or an author may use, and review rows built from a qualifying template.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";

import type { YamlValue } from "../../core/yaml.ts";
import { A, B, C, runId } from "./turn-harness.process.test.ts";

export const CATALOG = `models:
  - id: alpha-one
    family: alpha
    aliases: [a1]
    scores: {low: 40, high: 60}
  - id: alpha-two
    family: alpha
    scores: {high: 58}
  - id: alpha-one-mini
    family: alpha
    scores: {high: 45}
  - id: beta-one
    family: beta
    aliases: [b1]
    scores: {high: 62}
  - id: beta.two
    family: beta
    scores: {high: 55}
  - id: beta-two
    family: beta
    scores: {high: 55}
  - id: gamma-x
    family: Gamma
    rating: unrated
    scores: {high: 70}
  - id: nofam-1
    scores: {high: 50}
  - id: lab/routed-9
    family: beta
    aliases: [routed-9]
    scores: {high: 52}
`;
const LOCAL = `models:
  - id: local-alpha
    family: alpha
    scores: {high: 61}
`;

/** The catalog and assets paths, in a directory removed at exit; the local overlay sits by the assets. */
export function catalogFiles(): { readonly catalog: string; readonly assets: string } {
  const dir = mkdtempSync(join(tmpdir(), "qualifying-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "home"));
  const catalog = join(dir, "catalog.yaml");
  writeFileSync(catalog, CATALOG);
  writeFileSync(join(dir, "home", "catalog.local.yaml"), LOCAL);
  return { catalog, assets: join(dir, "home", "assets.yaml") };
}

/** Model spellings: ids, aliases, case and separators, prefixes, an effort, and non-text. */
export const NAMES: readonly unknown[] = [
  "alpha-one",
  "a1",
  "ALPHA-ONE",
  " alpha-one ",
  "alpha_one",
  "alpha-two",
  "alpha-one-mini",
  "beta-one",
  "b1",
  "beta.two",
  "beta-two",
  "beta_two",
  "gamma-x",
  "nofam-1",
  "routed-9",
  "lab:routed-9",
  "lab/routed-9",
  "beta:beta-one",
  "local-alpha",
  "alpha-one@high",
  "alpha-one and beta-one",
  "unknown-7",
  "",
  5,
  null,
];

/** Mostly `value`: a template field changes in about one row of twenty. */
export const often = <T>(value: T, ...others: T[]): fc.Arbitrary<T> =>
  fc.oneof(
    { weight: 40, arbitrary: fc.constant(value) },
    { weight: 2, arbitrary: fc.constantFrom(...others) },
  );

/** A reviewer's row for the author `alpha-one`: cross-family by `beta-one`, or same-family. */
export function reviewRow(
  base: string = A,
  head: string = B,
): fc.Arbitrary<Record<string, unknown>> {
  const templates = fc.constantFrom(
    { model: "beta-one", family: "beta", relation: "cross-family" },
    { model: "alpha-two", family: "alpha", relation: "same-family" },
    { model: "b1", family: "beta", relation: "cross-family" },
  );
  return fc
    .record({
      template: templates,
      model: often<unknown>(undefined, ...NAMES),
      family: often<unknown>(undefined, "beta", "alpha", "Beta", "gamma", null, 5),
      provider: often<unknown>("lab", "lab/x", "la b", "a:b", "", 5, undefined),
      effort: often<unknown>("high", "HIGH", " low ", "turbo", "", 5, undefined),
      relation: often<unknown>(undefined, null, "same-family", "cross-family", "other"),
      role: often<unknown>("reviewer", "implementer", undefined),
      author_family: often<unknown>("alpha", "beta", null, undefined, "Alpha"),
      implementer: often<unknown>("alpha-one", "a1", "alpha-two", undefined, 5),
      dirty: often<unknown>(false, true, null, 0, undefined),
      run_id: often<unknown>("r1", "r2", undefined, 5),
      odd_run: fc.oneof(
        { weight: 12, arbitrary: fc.constant(undefined) },
        { weight: 1, arbitrary: runId },
      ),
      evidence: often<unknown>(
        ["clean"],
        [],
        ["clean", "https://x.io/a"],
        ["bad pointer"],
        ["https://u@x.io/y"],
        "clean",
        [5],
        ["ok", "https://x.io/\u00e9"],
      ),
      report: often<unknown>(undefined, null, "https://r.io/1", "nope", "", "https://r\u00e9.io/1"),
      base: often<unknown>(base, null, undefined, "abc", C, base.toUpperCase()),
      head: often<unknown>(head, C, undefined, "xyz"),
      delta_from: often<unknown>(undefined, null, base, head, C, "xyz"),
      scope: often<unknown>(undefined, "range-diff", "merge-resolution"),
      result: often<unknown>("clean", "findings", "weird", undefined),
      event: often<unknown>(undefined, "implementation", "review-round"),
      unexecuted: often<unknown>(undefined, [], ["a"]),
      resolves: often<unknown>(undefined, [], ["r2"], "r2"),
    })
    .map(({ template, odd_run, ...fields }) => {
      const row: Record<string, unknown> = { ...fields, ...template };
      for (const key of ["model", "family", "relation"] as const)
        if (fields[key] !== undefined) row[key] = fields[key];
      if (odd_run !== undefined) row.run_id = odd_run;
      // JSON drops the undefined fields, as the rows Python reads lack them.
      return JSON.parse(JSON.stringify(row)) as Record<string, unknown>;
    });
}

/** A JSON value as the YAML mappings the asset readers take. */
export function toMap(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(toMap);
  if (value !== null && typeof value === "object")
    return new Map(Object.entries(value).map(([key, item]) => [key, toMap(item)]));
  return value as YamlValue;
}
