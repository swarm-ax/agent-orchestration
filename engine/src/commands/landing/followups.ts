import { preference } from "../../core/assets.ts";
import { strip, type YamlMap } from "../../core/yaml.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { more, shellQuote } from "../../supervision/text.ts";
import {
  cap,
  followupOrigin,
  needLabel,
  scalarText,
  toGatePy,
  type PyObject,
} from "../assets/followups-read.ts";
import { gateFollowup } from "../ledger/gate-rows.ts";
import type { ApprovedLandingPorts } from "./approved-landing.ts";
import * as ld from "./entry.ts";
import { association, edit, matching } from "./followup-association.ts";
import { resetText, scanFollowupQuota } from "./followup-quota.ts";

type Id = ld.ForgeItem;
type Row = YamlMap;
export type Match = readonly [Row, string];
type Reason = "followup-association" | "review-followup-ready" | "review-followup-reset";
type Policy = Pick<ld.LandingPolicy, "repo" | "aliases">;
export type FollowupContext = {
  a: ld.LandArgs;
  replay: ld.LandArgs;
  policy: Policy;
  assets: Row;
  item: Id | null;
  linked: readonly string[];
  now: models.Now;
  catalog: () => Row;
};
export type FollowupPlan = {
  catalog: Row;
  holdHours: number;
  followups: NonNullable<
    ReturnType<NonNullable<ApprovedLandingPorts["followupInputs"]>>
  >["followups"];
  lines: string[];
  action?: string;
  reason?: Reason;
  blockers: PyObject[];
  blockingInputs: [string, string | null][];
};

const str = (e: Row, key: string, fallback = "") =>
  models.truthy(e.get(key)) ? scalarText(e.get(key)) : fallback;
const isLand = ld.isLandFollowup;
const sameRef = (all: Row[], ref: string) => all.filter((e) => e.get("ref") === ref);

function done(a: ld.LandArgs, all: Row[], refs: string[], lead = "then clear it with") {
  const clear = new Array<string>(),
    choose = new Array<string>(),
    manual = new Array<string>();
  for (const ref of new Set(refs)) {
    const entries = sameRef(all, ref);
    const other = entries.filter((e) => !isLand(e));
    const kinds = new Set(other.map((e) => str(e, "kind", "other")));
    const short = ref.length <= 40 ? ref : ref.slice(0, 37) + "...";
    if (kinds.size) manual.push(`${shellQuote(short)} (also has ${[...kinds].join(", ")})`);
    else (entries.length > 1 ? choose : clear).push(edit(a, "--done", ref));
  }
  const parts = [];
  if (clear.length) parts.push(`${lead} ${clear.join("; ")}`);
  if (choose.length) parts.push("list the choices with " + choose.join("; "));
  if (manual.length)
    parts.push("remove only the review entry of " + manual.join(", ") + " in assets.yaml");
  return parts.length ? parts.join("; ") : lead.replace(" with", "");
}

export function planFollowups(ctx: FollowupContext): FollowupPlan {
  const { assets } = ctx;
  const ref = ld.optStr(ctx.a, "ref") ?? "";
  const item = ctx.item ?? ld.parseForgeItem(ref) ?? null;
  const raw = assets.get("followups"),
    pref = preference(assets, "land_hold_hours");
  const all = Array.isArray(raw) ? raw.filter((e): e is Row => e instanceof Map) : [];
  const { matches, blockers, hold } = matching({ ...ctx, item }, all, ref);

  const plan: FollowupPlan = {
    catalog: ctx.catalog(),
    holdHours: typeof pref === "number" && pref >= 0 ? pref : 4,
    followups: matches.map(([row, label]) => [
      ld.yamlToPlain(row) as Record<string, unknown>,
      label,
    ]),
    lines: [],
    blockers: [],
    blockingInputs: [],
  };
  if (matches.length) decide(ctx, plan, all, matches);
  if (hold) {
    for (const e of blockers) block(plan, e, null);
    plan.lines = [];
    plan.reason = "followup-association";
    plan.action = association(ctx, hold, ref, plan.lines);
  }
  return plan;
}

function block(plan: FollowupPlan, row: Row, reset: string | null): void {
  const entry = toGatePy(row);
  plan.blockingInputs.push([gateFollowup(entry), reset]);
  plan.blockers.push(entry);
}

function decide(ctx: FollowupContext, plan: FollowupPlan, all: Row[], matches: Match[]) {
  const { a, assets, now } = ctx;
  const raw = ld.optStr(a, "available");

  const available = models.discovery({ available: raw });
  const { check, exposed } = scanFollowupQuota(assets, plan.catalog, available, now);
  const counts = new Map<string, number>(),
    needs = new Set<string>(),
    ready: string[] = [];
  let soon, later;
  for (const [e, stored] of matches) {
    const need = strip(str(e, "needs"));
    const { matched, usable, reset } = check(need, e.get("fail_on_low") === true);
    if (available !== undefined && !matched) continue;
    const label = needLabel(need, available, exposed);
    needs.add(label);
    if (usable) {
      ready.push(stored);
      block(plan, e, null);
    } else if (reset && reset.ms <= now.ms + plan.holdHours * 3_600_000) {
      if (!soon || reset.ms < soon.ms) soon = reset;
      block(plan, e, resetText(reset, 0, true));
    } else if (reset && (!later || reset.ms < later.reset.ms)) later = { reset, label, stored };
    const status = describe(usable, matched, reset);
    const line = `followup: ${str(e, "kind")} ${strip(stored)} needs ${label} — ${status} (${followupOrigin(e)}); ${done(a, all, [stored], "if complete, clear it with")}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  plan.lines = details(counts, ready.length > 0, a["full"] === true);
  if (ready.length > 0) {
    plan.lines.push(selectCommand(a, raw));
    plan.reason = "review-followup-ready";
    plan.action = "hold landing; run the cross-family review, " + done(a, all, ready);
  } else if (soon) {
    plan.reason = "review-followup-reset";
    plan.action = `hold landing until ${resetText(soon, 120_000)}; schedule a wakeup, run the cross-family review, then land; at the wakeup, rerun land-check`;
  } else if (later)
    plan.action = `land now; schedule a wakeup at ${resetText(later.reset, 120_000)} to run the cross-family review (needs ${later.label}), fix forward on its findings, ${done(a, all, [later.stored], "then")}`;
  else if (needs.size)
    plan.action = `land now; the cross-family review stays queued as a post-merge follow-up (needs ${[...needs].slice(0, 3).join(", ")}${needs.size > 3 ? ` (+${needs.size - 3} more)` : ""}); the next probe/followups --due shows it as due; run it then and fix forward`;
}

function selectCommand(a: ld.LandArgs, raw: string | undefined) {
  const args = ["--role", "reviewer", "--ref"];
  args.push(String(a["ref"]), "--complexity", "<complexity>", "--risk", String(a["risk"]));
  args.push(
    "--implementer",
    "<implementer-model>",
    "--available",
    (ld.named(a, "available") ? raw : undefined) ?? "<available>",
  );
  const select = ld.orchCommand(a, "select", args, ["assets", "catalog"]);
  const hint = ld.named(a, "available")
    ? ""
    : " # fill <available> with discovered provider:model pairs";
  return "run: " + select + hint;
}

function describe(
  usable: boolean,
  matched: boolean,
  reset: Parameters<typeof resetText>[0] | undefined,
) {
  if (usable) return "usable now";
  if (reset) return `renews ${resetText(reset)}`;
  return matched ? "renews unknown" : "no matching model offered";
}

function details(counts: Map<string, number>, ready: boolean, full: boolean) {
  const lines = [...counts].map(([line, n]) => (n > 1 ? `${line} (×${n})` : line));
  if (ready && !full && lines.length > 1)
    return [`${lines.find((line) => line.includes(" — usable now ("))}; ${more(lines.length - 1)}`];
  return cap(lines, full);
}

const FU0 = { exposed: [], holdHours: 4, allFollowups: [], followups: [], hold: null };
export function followupPorts(
  fu: FollowupPlan | undefined,
  gate: { followupBlockers?: readonly PyObject[]; hold: (reason: string) => number },
  inputs: Record<string, unknown>,
  emit: (line: string) => void,
): Pick<ApprovedLandingPorts, "followupInputs" | "followupDecision"> {
  return {
    followupInputs: (catalog) => ({
      ...FU0,
      ...fu,
      catalog: catalog ?? fu?.catalog,
      hold: fu?.reason,
    }),
    followupDecision: ({ approve }) => {
      if (fu?.reason) {
        inputs["blocking_followups"] = fu.blockingInputs;
        gate.followupBlockers = fu.blockers;
        gate.hold(fu.reason);
        delete gate.followupBlockers;
        fu.lines.forEach(emit);
        return { stop: ld.hold(fu.reason, fu.action ?? null, false) };
      }
      fu?.lines.forEach(emit);
      return approve(fu?.action);
    },
  };
}
