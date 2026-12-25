import { formatIso } from "../../circuit/quota-status.ts";
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { preference, type YamlMap } from "../../core/entry.ts";
import { openCatalog } from "../../host/catalog.ts";
import { openPolicy } from "../../host/policy.ts";
import { openThread } from "../../host/thread.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resolveImplementer, truthy } from "../../reviewer-selection/entry.ts";
import * as res from "../shared/result.ts";
import * as fc from "./failure-classify.ts";

const re = (p: string, f = ""): RegExp => pythonRegex(p, f);
const ASCII_PRINT = re(String.raw`^[\x20-\x7e]+\Z`);
const TPM_RE = re(
  String.raw`(?<![.\w])(?:tpm|tokens?[ -]*(?:per|/)[ -]*min(?:ute)?s?|per[ -]minute[ -]tokens?)\b`,
  "i",
);
const DELAY_RE = re(
  String.raw`\b(?:try again in|retry[ -]after[:=]?)\s+(\d{1,9}(?:\.\d{1,9})?)\s*(?:s(?:ec(?:ond)?s?)?\b|$)`,
  "i",
);
const REQ_RE = re(String.raw`\brequested[:=]?\s+(\d{1,18}(?:,\d{3})*)\b`, "i");
const REL_RE = re(String.raw`(?:resets?|try again)\s+in\s+`, "i");
const ISO_RE = re(String.raw`\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}(?::\d{2})?(Z|[+-]\d{2}:?\d{2})`);
const ZONE_RE = re(String.raw`\((UTC|GMT|[A-Za-z_][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)+)\)`);
const RETRO_RE = re(
  String.raw`^(?:navigation|automated-checks|coding-standards|agents-md|tool-economy|no-ops|information-access|refusal|unknown)\Z`,
);
const POL_ORDER = ["ending", "spend-first", "normal", "preserve", "avoid"];
export const WS_RE = re(String.raw`\s+`, "g");
export const WRITE_FAIL_NOTE =
  "note: failure friction could not be logged; restore read access to assets and write access to the ledger";
export const SKIP_NOW_NOTE =
  "note: ledger write skipped with --now and no explicit ledger location; to record it, rerun with --ledger <ledger.jsonl>";

export type Ctx = {
  env: { cwd: string; env: Readonly<Record<string, string | undefined>> };
  view: { assets: YamlMap; path: string; pool: (id: string) => string };
  p: { message: string; provider: string | undefined; model: string | undefined; full: boolean };
  pool: YamlMap | undefined;
  now: { ts: string; ms: number; off: number };
  file: string;
  disp: string;
  text: string;
  ref: string;
};

const isInt = (v: unknown, min = 0): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= 2 ** 31 - 1;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const hint = (o: string, c: string, repo: string, ref: string, role: string) =>
  `log: --event complete --outcome ${o} --failure-class ${c} --ref ${shellQuote(ref)} --role ${shellQuote(role)} --repo ${shellQuote(repo)}`;
const stopLine = (ref: string) =>
  `action: stop retrying ${ref} and report it to the user with the evidence (error text, last messages, ledger lines)`;
const rankOf = (v: unknown): number => {
  const i = POL_ORDER.indexOf(str(v) ?? "avoid");
  return i < 0 ? (typeof v === "string" ? 2 : 4) : i;
};

const provs = (a: YamlMap): unknown[] => {
  const l = a.get("providers");
  return Array.isArray(l) ? l : [];
};
export const configuredCaps = (a: YamlMap): boolean =>
  provs(a).some(
    (p) => p instanceof Map && typeof p.get("id") === "string" && isInt(p.get("max_concurrent"), 1),
  );
export function providerConfig(
  a: YamlMap,
  fn: (id: string) => string,
  id?: string,
): YamlMap | undefined {
  if (id === undefined) return undefined;
  const pid = fn(id).toLowerCase();
  return provs(a).find(
    (p): p is YamlMap => p instanceof Map && str(p.get("id"))?.toLowerCase() === pid,
  );
}
export function unreadableProvider(pool: YamlMap | undefined): boolean {
  if (pool === undefined || pool.size === 0) return false;
  if (pool.has("policy") && typeof pool.get("policy") !== "string") return true;
  const raw = pool.get("groups");
  if (raw === undefined || raw === null) return false;
  if (!Array.isArray(raw)) return true;
  for (const g of raw) {
    if (!(g instanceof Map)) return true;
    if (g.has("policy") && typeof g.get("policy") !== "string") return true;
    const ms: unknown = g.get("models");
    if (
      ms !== undefined &&
      ms !== null &&
      (!Array.isArray(ms) || ms.some((m) => typeof m !== "string"))
    )
      return true;
  }
  return false;
}

function inferProbeKind(pool: YamlMap | undefined): string | undefined {
  if (pool === undefined || pool.get("policy") === "avoid") return undefined;
  const probe = pool.get("probe");
  if (probe instanceof Map && truthy(probe.get("kind"))) return str(probe.get("kind"));
  const raw = pool.get("groups");
  const gs = Array.isArray(raw) ? raw.filter((g): g is YamlMap => g instanceof Map) : [];
  const pr = rankOf(pool.get("policy") ?? "normal");
  const avoided =
    pr === 4 && !gs.some((g) => Math.max(pr, g.has("policy") ? rankOf(g.get("policy")) : 0) < 4);
  if (truthy(pool.get("pay_per_use")) || avoided) return undefined;
  const id = str(pool.get("id"))?.toLowerCase() ?? "";
  return ["antigravity", "claude", "codex"].includes(id) ? id : undefined;
}

export function loadPolicyKnown(
  knownArgs: readonly string[],
  repoArg: string | undefined,
  repoDir: string,
  rootDir: string,
): { known: fc.KnownEntry[]; notes: string[]; err?: res.CommandResult } {
  const own = openPolicy(repoDir);
  const pol = own.found || rootDir === repoDir ? own : openPolicy(rootDir);
  if (pol.fields.has("Refusal") || pol.fields.has("Ledger"))
    res.deferNow("repo policy override needs Python");
  if (knownArgs.length > 0) {
    try {
      return { known: fc.parseKnown(knownArgs), notes: [] };
    } catch (e) {
      if (res.deferralReason(e) !== undefined) throw e;
      return {
        known: [],
        notes: [],
        err: res.handled(1, [
          e instanceof Error ? e.message : String(e),
          "action: fix the --known pattern (REGEX=>ACTION) and rerun failure",
        ]),
      };
    }
  }
  if (pol.fields.has("Known failures")) res.deferNow("repo Known failures needs Python");
  return {
    known: [],
    notes: !pol.found && repoArg !== undefined ? [`no repo policy found in ${repoArg}`] : [],
  };
}

export function classify(
  ctx: Ctx,
  known: readonly fc.KnownEntry[],
): [fc.ClassifyResult, string | undefined] {
  const { env, view, p, pool, now, file, text } = ctx;
  const cat = openCatalog({ cwd: env.cwd, assetsPath: file, env: env.env });
  const fam =
    p.model !== undefined && p.model !== ""
      ? resolveImplementer(cat, p.model)?.get("family")
      : undefined;
  const sel = fc.refusalSelectors(inferProbeKind(pool), p.provider, str(fam));
  const tz = str(preference(view.assets, "quota_reset_timezone"));
  const clsRes = fc.classifyFailure(p.message, now.ms, {
    known,
    nowOffset: now.off,
    ...(tz !== undefined ? { timeZone: tz } : {}),
    refusals: fc.compileRefusalPatterns(cat, view.assets, sel, false),
    refusalText: fc.compileRefusalPatterns(cat, view.assets, sel, true),
  });
  if (clsRes.cls === "quota" && clsRes.resetMs === null && !REL_RE.test(text) && ZONE_RE.test(text))
    res.deferNow("quota reset timezone needs Python");
  return [clsRes, sel.modelFamily ?? sel.family];
}

const offOf = (t: string) =>
  t === "Z" ? 0 : (t[0] === "-" ? -1 : 1) * (Number(t.slice(1, 3)) * 60 + Number(t.slice(-2)));
const resetStr = (text: string, ms: number | null, off: number): string => {
  if (ms === null) return "unknown";
  if (REL_RE.test(text)) return formatIso(ms, off);
  const iso = ISO_RE.exec(text)?.[1];
  const zone = ZONE_RE.exec(text)?.[1];
  return formatIso(ms, iso !== undefined ? offOf(iso) : zone === "UTC" || zone === "GMT" ? 0 : off);
};

export function frictionRow(
  ctx: Ctx,
  repo: string,
  cls: string,
  ev: { error_excerpt: string; error_hash: string },
): Record<string, unknown> {
  const { env, view, p, now, ref, text } = ctx;
  const rc = str(preference(view.assets, "ledger.friction_default_category"));
  const rs = str(preference(view.assets, "ledger.friction_default_severity"));
  const cat =
    fc.FAILURE_CATEGORIES[cls] ?? (rc !== undefined && RETRO_RE.test(rc) ? rc : "unknown");
  const sev = rs !== undefined && ["P0", "P1", "P2", "P3"].includes(rs) ? rs : "P3";
  const row: Record<string, unknown> = {
    ts: now.ts,
    event: "friction",
    repo,
    ref,
    severity: sev,
    category: cat,
    component: "skill:agent-orchestration",
    note: `Dispatch or worker failure (${cls})`,
    failure_class: cls,
    ...ev,
  };
  const h = openThread({ cwd: env.cwd, assetsPath: view.path, env: env.env }).harness;
  if (h !== undefined) row.harness = h;
  const pid = (p.provider ?? "").trim();
  if (pid !== "" && !ASCII_PRINT.test(pid)) res.deferNow("non-ASCII provider needs Python");
  if (!["", "unknown", "unverified"].includes(pid.toLowerCase()))
    Object.assign(row, { provider: pid, provider_instance: view.pool(pid) });
  const cap = fc.capabilityFailure(cls, text);
  if (cap !== undefined) row.capability_field = cap;
  return row;
}

export const refusalOpts = (
  a: YamlMap,
): { retries: number; reword: boolean; maxFamilies: number } => {
  const [r, rw, mf] = [
    preference(a, "refusal.retries"),
    preference(a, "refusal.reword_first"),
    preference(a, "refusal.max_families"),
  ];
  return {
    retries: isInt(r) ? r : 1,
    reword: typeof rw === "boolean" ? rw : true,
    maxFamilies: isInt(mf, 1) ? mf : 2,
  };
};

const rlAct = (ctx: Ctx, n: number, bad: boolean): string => {
  if (n >= fc.MAX_RETRIES) return stopLine(ctx.ref);
  const cap = ctx.pool?.get("tpm_limit");
  const req = isInt(cap, 1) && TPM_RE.test(ctx.text) ? REQ_RE.exec(ctx.text) : null;
  const wait = DELAY_RE.exec(ctx.text)?.[1] ?? "60";
  const over = isInt(cap, 1) && req !== null && Number(req[1]?.replaceAll(",", "") ?? "0") > cap;
  return n > 0 || over
    ? `action: confirm the old child stopped, then resume in a fresh context with a progress summary after ${wait}s; ${fc.RESERVE_BEFORE_RETRY} (references/supervision.md#failure-mode-retries)`
    : `action: ${bad ? `after ${wait}s,` : `retry once after ${wait}s;`} ${fc.RESERVE_BEFORE_RETRY}; if the rate limit recurs, rerun failure with the new error`;
};
const tailAct = (
  c: string,
  ref: string,
  n: number,
  seen: readonly string[],
  cap: boolean,
  bad: boolean,
): string => {
  if (n >= fc.MAX_RETRIES) return stopLine(ref);
  const r = cap ? `; ${fc.RESERVE_BEFORE_RETRY}` : "";
  if (c === "context-cap")
    return `action: confirm the old child stopped (references/supervision.md), then start a replacement with the partial results (branch, commit, last completed step) and a narrower scope covering only the remaining work${r}`;
  if (c === "tool" && seen.at(-1) === "tool")
    return `action: rerun select with the failing model removed from --available and ${cap ? "log its new selection with orch.py log --event select before dispatch" : "dispatch its candidate"}`;
  return bad
    ? `action: ${fc.RESERVE_BEFORE_RETRY}`
    : `action: retry once${c === "tool" ? " on the same model" : ""}${r}`;
};
const headLines = (ctx: Ctx, cls: string, n: number, notes: readonly string[], bad: boolean) => {
  const out = [
    ...(ctx.p.full ? [`class: ${cls}`, `retries: ${n}/${fc.MAX_RETRIES}`] : []),
    ...notes.map((s) => `note: ${s}`),
  ];
  if (bad && ctx.p.provider !== undefined)
    out.push(
      `note: provider ${shellQuote(ctx.p.provider)} has unreadable configuration; run orch.py check --assets ${shellQuote(ctx.disp)}`,
    );
  return out;
};
export function actionLines(
  ctx: Ctx,
  a: [
    string,
    string,
    fc.ClassifyResult,
    readonly string[],
    boolean,
    boolean,
    readonly string[],
    number,
  ],
): string[] {
  const [repo, role, r0, notes, capped, bad, seen, n] = a;
  const { cls, knownHit: hit, resetMs } = r0;
  const [resv, cr, rs] = [
    capped ? `; ${fc.RESERVE_BEFORE_RETRY}` : "",
    capped ? `; for any child retry, ${fc.RESERVE_BEFORE_RETRY}` : "",
    resetStr(ctx.text, resetMs, ctx.now.off),
  ];
  const h = (o: string) => hint(o, cls, repo, ctx.ref, role);
  const lines = headLines(ctx, cls, n, notes, bad);
  if (hit !== undefined)
    return [
      ...lines,
      ...(ctx.p.full ? [`known: ${hit.regexText}`] : []),
      h("<ok|failed>"),
      `action: ${hit.action}${cr}`,
    ];
  if (cls === "quota")
    return [
      ...lines,
      ...(ctx.p.full ? [`resets: ${rs}`] : []),
      h("quota"),
      `action: quota (resets ${rs}): if the limit is the model provider's, run orch.py exhaust <provider> "<error text>" (add --model or --group per references/quota-errors.md) and follow the quota order in references/harnesses.md; otherwise treat it as infra: rerun once${resv}`,
    ];
  if (cls === "infra")
    return [
      ...lines,
      h("<ok|failed>"),
      `action: rerun the failed job or command once (references/verification.md); if it fails again, diagnose it as a real failure${cr}`,
    ];
  return [
    ...lines,
    h("failed"),
    cls === "rate-limit" ? rlAct(ctx, n, bad) : tailAct(cls, ctx.ref, n, seen, capped, bad),
  ];
}
