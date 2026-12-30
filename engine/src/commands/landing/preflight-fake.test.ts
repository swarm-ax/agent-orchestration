// Pure-TS preflight test harness (no Python or oracle imports).
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { YamlMap } from "../../core/yaml.ts";
import { expandUser } from "../review/report-text.ts";
import {
  hold,
  landCheckCommand,
  landingInputs,
  LandingError,
  LandingTimeout,
  optStr,
} from "./entry.ts";
import type {
  ForgeRange,
  Json,
  JsonObject,
  LandArgs,
  LandingInputs,
  LandingStop,
  PreflightFacts,
  Target,
} from "./entry.ts";
import { PyOSError } from "./forge/errors.ts";
import { cellFile } from "./read-json-fake.test.ts";
import { sha, toYaml } from "./target-fake.test.ts";

export const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
export const GATE = "/b5-oracle/gate.json";

/** The oracle's `expanduser`: `~` is /home/oracle and `~name/...` is /home/name/..., as a password
 * database would answer. The TypeScript reader expands with the real `expandUser`, which defers. */
export const expand = (path: string): string => {
  if (path === "~" || path.startsWith("~/")) return "/home/oracle" + path.slice(1);
  const slash = path.indexOf("/");
  return path.startsWith("~") && slash > 1
    ? `/home/${path.slice(1, slash)}${path.slice(slash)}`
    : path;
};

/** The target facts `gather` returns, in the oracle's field names. */
export type TargetCell = {
  remote: string | null;
  head: string | null;
  base: string | null;
  branch: string | null;
  tip: string | null;
  fresh: boolean;
  policy: JsonObject;
  error: string;
  warnings: readonly string[];
  kind: string;
  cap: JsonObject;
  skill: string | null;
  range: string;
  timed_out: boolean;
};

/** `admit`: null admits; otherwise the lines it prints, then a ValueError or a hold. */
export type AdmitCell = null | { print?: readonly string[]; raise?: string; hold?: string };

/** One preflight cell: every fake read's answer. */
export type Cell = {
  item: { repo: string; itemId: string };
  raw: JsonObject;
  view: JsonObject;
  reconcile: string | null;
  read: ForgeRange | string;
  review_base: string;
  links: Record<string, string>;
  files: Record<string, Json>;
  missing: string;
  target: TargetCell;
  compat: { warnings: readonly string[]; hold: string | null };
  options: JsonObject;
  admit: AdmitCell;
  identity: JsonObject | string;
};

export const T = "github.com/o/r#12";
export const STATE: ForgeRange = {
  repo: "github.com/o/r",
  target: T,
  base: sha("c"),
  base_ref: "main",
  head: sha("a"),
};
export const SAVED = { version: 1, decision: "land" };
export const RECEIPT_FILE = "/home/oracle/r.json";
export const TARGET: TargetCell = {
  remote: "origin",
  head: sha("a"),
  base: sha("b"),
  branch: "main",
  tip: sha("c"),
  fresh: true,
  policy: { Mark: "target" },
  error: "",
  warnings: [],
  kind: "",
  cap: { Mark: "cap" },
  skill: null,
  range: "",
  timed_out: false,
};

/** An admitted cell: every read answers, nothing holds. */
export const BASE: Cell = {
  item: { repo: STATE.repo, itemId: "12" },
  raw: {},
  view: {},
  reconcile: null,
  read: STATE,
  review_base: sha("b"),
  links: {},
  files: { [RECEIPT_FILE]: SAVED },
  missing: "git -C /repo remote -v",
  target: TARGET,
  compat: { warnings: [], hold: null },
  options: { on_cap: "final-review", post_cap_fix_review: "never" },
  admit: null,
  identity: { "Repo-name": "repo-a" },
};

const targetOf = (t: TargetCell): Target => ({
  remote: t.remote,
  head: t.head,
  base: t.base,
  branch: t.branch,
  tip: t.tip,
  fresh: t.fresh,
  policy: t.policy,
  error: t.error,
  warnings: t.warnings,
  reason: "",
  fix: "",
  setup: "",
  kind: t.kind,
  moved: false,
  adapter: false,
  resolve: "",
  ask: "",
  capPolicy: t.cap,
  skillHold: t.skill,
  rangeError: t.range,
  timedOut: t.timed_out,
});

/** A cell file: a parsed value, `<invalid>`, `<bug>`, `<runtime>`, or text each side parses (`cellFile`). */
function readFile(files: Record<string, Json>, path: string): Json {
  if (!(path in files)) throw new PyOSError(`no such file: ${path}`);
  const value = files[path] ?? null;
  if (value === "<invalid>") throw new SyntaxError(path);
  if (value === "<bug>") throw new TypeError(path);
  if (value === "<runtime>") throw Object.assign(new Error(path), { name: "RuntimeError" });
  return cellFile(value);
}

/** P10 as the fake range reader answers it, with Python's live-range check after the read. */
function prepared(c: Cell, calls: unknown[], a: LandArgs, once: boolean, saved: unknown) {
  calls.push(["read", a["target"] ?? null, a["adapter"] ?? null, once]);
  if (c.read === "<timeout>") throw new LandingTimeout("wait-checks budget expired");
  if (typeof c.read === "string") throw new LandingError(c.read);
  if (saved !== null) calls.push(["receipt", saved]);
  const [base, head] = [c.review_base, c.read.head];
  for (const [value, live] of [
    [optStr(a, "base"), base],
    [optStr(a, "head"), head],
  ] as const)
    if (value !== undefined && value.toLowerCase() !== live) {
      const command = landCheckCommand(a, ["--base", base, "--head", head], ["base", "head"]);
      throw new LandingError(`live review range is ${base}..${head}; rerun with ${command}`);
    }
  return { a: { ...a, base, head }, prepared: { item: c.item, state: c.read } };
}

function factsFor(c: Cell, calls: unknown[], emit: (line: string) => void): PreflightFacts {
  return {
    target: {
      gather: (a, state) => {
        const fields = [a["target"], a["adapter"], a["head"]].map((value) => value ?? null);
        calls.push(["gather", ...fields, state?.head ?? null]);
        return targetOf(c.target);
      },
      admit: (a) => {
        calls.push(["admit", a["risk"] ?? null, a["base"] ?? null, a["head"] ?? null]);
        if (c.admit === null) return undefined;
        for (const line of c.admit.print ?? []) emit(line);
        if (c.admit.raise !== undefined) throw new LandingError(c.admit.raise);
        return hold("target-tip-unknown", c.admit.hold ?? null);
      },
    },
    reconcileMergedReceipt: () => {
      calls.push(["reconcile"]);
      return c.reconcile === null ? null : hold("receipt-or-forge", c.reconcile);
    },
    prepare: (a, once, saved) => prepared(c, calls, a, once, saved),
    reportForgeCi: (state) => calls.push(["ci", state.head, GATE]),
    missingTarget: () => {
      calls.push(["missing"]);
      return c.missing;
    },
    realpath: (path) => {
      const full = expand(path);
      return c.links[full] ?? (full.startsWith("/") ? full : `/b5-oracle/cwd/${full}`);
    },
    checkoutCompatibility: () => {
      calls.push(["compat", true]);
      return c.compat;
    },
    reviewOptions: (policy) => {
      calls.push(["options", policy["Mark"] ?? null]);
      return c.options;
    },
    identityPolicy: (tip) => {
      calls.push(["identity", tip]);
      if (c.identity === "<timeout>") throw new LandingTimeout("identity read timed out");
      if (typeof c.identity === "string") throw new LandingError(c.identity);
      return c.identity;
    },
  };
}

/** Runs the TypeScript preflight on a namespace and a cell, with the cell's fakes. */
export function runPreflight(
  ns: LandArgs,
  c: Cell,
): { result: LandingInputs | LandingStop; lines: string[]; calls: unknown[] } {
  const calls: unknown[] = [];
  const lines: string[] = [];
  const emit = (line: string) => lines.push(line);
  const result = landingInputs({
    a: ns,
    repoDir: root,
    ledgerRealpath: GATE,
    assets: toYaml(c.view) as YamlMap,
    readJson: (path) => readFile(c.files, expandUser(path, "/home/oracle")),
    emit,
    facts: factsFor(c, calls, emit),
  });
  return { result, lines, calls };
}
