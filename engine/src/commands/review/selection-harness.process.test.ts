// The fixtures of the `--selection` differential (A2a, Part of #617): a receipt and its binding,
// the ledger text they write, the Python body that runs the real `_load_selection` over files
// written to a temp directory per op, and the port over the same files.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { readAssets } from "../selection/io.ts";
import { harnessView } from "./caller-view.ts";
import { loadSelection } from "./selection-load.ts";

const temp = mkdtempSync(join(tmpdir(), "ao-selection-"));
export const NOW = "2026-12-23T12:00:00+00:00";
export const SEL = "sel-1";
export const R = "openai:gpt-6-3-astra@high";
export const OTHER = "anthropic:claude-opus-5-5@high";
export type Files = Record<string, string>;
export type Args = Record<string, string | null>;
export type Row = Record<string, unknown>;

// Floats stay floats in the ledger text: these strings are written unquoted.
const FLOATS = ["#0.0", "#1.0", "#2.0", "#2.5"];
const line = (row: Row): string =>
  FLOATS.reduce((text, mark) => text.replaceAll(`"${mark}"`, mark.slice(1)), JSON.stringify(row));
export const ledger = (...rows: (Row | string)[]): string =>
  rows.map((row) => `${typeof row === "string" ? row : line(row)}\n`).join("");

export const RECEIPT: Row = {
  event: "select-receipt",
  run_id: SEL,
  ts: "2026-12-23T11:00:00+00:00",
  repo: "r",
  ref: "v1",
  role: "reviewer",
  complexity: "hard",
  risk: "high",
  provisional: true,
  service_tier: "default",
  rubric: null,
  rung: R,
  candidates: [R, OTHER],
  score_breakdown: { [R]: { capability: 3 }, [OTHER]: { capability: "#2.5", measured_cost: [1] } },
};
export const BOUND: Row = {
  event: "select",
  run_id: SEL,
  worker_run: "w-1",
  role: "reviewer",
  repo: "r",
  ref: "v1",
  rung: R,
  ts: "2026-12-23T11:30:00+00:00",
};
const RUBRIC = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
export const rubric = (value: unknown): Row =>
  Object.fromEntries(RUBRIC.map((key) => [key, value]));
export const without = (row: Row, key: string): Row =>
  Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));

export const BODY = String.raw`
import argparse

def load(files, args):
    d = tempfile.mkdtemp(prefix="ao-sel-")
    for name, text in files.items():
        os.makedirs(os.path.dirname(os.path.join(d, name)), exist_ok=True)
        with open(os.path.join(d, name), "w") as f:
            f.write(text)
    a = argparse.Namespace(selection=None, assets=os.path.join(d, "assets.yaml"),
                           ledger=os.path.join(d, "ledger.jsonl"), now=None, run_id=None, reviewer=None,
                           ref=None, base=None, head=None, catalog=None, repo_dir=d, from_report=None,
                           observed=None, implementer=None, available=None)
    for key, value in args.items():
        setattr(a, key, os.path.join(d, value[1:]) if isinstance(value, str) and value.startswith("@") else value)
    core._asset_view.__globals__["_CURRENT_HARNESS"] = args.get("current_harness")
    actions = []
    core._action = lambda text: actions.append(text)
    rc = rounds._load_selection(core, a)
    return [rc, actions] if rc else [rc, a.run_id, a.reviewer]

OPS = {"load": load}
`;

/** The port over the same files: the directory's assets and ledger, and the op's clock. */
export function port(files: Files, args: Args, identity = false): unknown[] {
  const dir = mkdtempSync(join(temp, "op-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const a = Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      typeof value === "string" && value.startsWith("@") ? join(dir, value.slice(1)) : value,
    ]),
  );
  const ap = join(dir, "assets.yaml");
  // Every op runs at NOW, an aware instant `Date.parse` reads exactly.
  const now = Date.parse(String(a.now)) * 1000;
  const ports = {
    ap,
    ledger: join(dir, "ledger.jsonl"),
    assets: () => harnessView({ map: readAssets(ap), text: "" }, {}, a).map,
    now: () => now,
    identity: () => identity,
    matchesRepo: () => true,
  };
  const got = loadSelection(a, ports);
  if (got === undefined) return [null, a.run_id ?? null, a.reviewer ?? null];
  return "action" in got ? [1, [got.action]] : [null, got.runId, got.reviewer];
}

export const local = {
  load: (files: unknown, args: unknown): unknown[] => port(files as Files, args as Args),
};
