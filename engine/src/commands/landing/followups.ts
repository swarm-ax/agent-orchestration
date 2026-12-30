import { isWholeDecimal, preference } from "../../core/assets.ts";
import { strip, type YamlMap } from "../../core/yaml.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { more, shellQuote } from "../../supervision/text.ts";
import * as followups from "../assets/followups-read.ts";
import { gateFollowup } from "../ledger/gate-rows.ts";
import type {
  ApprovedLandingPorts,
  FollowupInputsResult,
  FollowupTuple,
} from "./approved-landing.ts";
import * as ld from "./entry.ts";
import { association, holdHints } from "./followup-association.ts";
import { resetText, scanFollowupQuota } from "./followup-quota.ts";

type Row = YamlMap;
type Match = readonly [Row, string];
export type FollowupContext = {
  a: ld.LandArgs;
  policy: Pick<ld.LandingPolicy, "repo" | "aliases">;
  assets: Row;
  item: ld.ForgeItem | null;
  linked: readonly string[];
  now: models.Now;
  catalog: () => Row;
};
export type FollowupPlan = Pick<FollowupInputsResult, "holdHours" | "followups"> & {
  catalog: Row;
  lines: string[];
  action?: string;
  reason?: "review-followup-ready" | "review-followup-reset" | "followup-association";
  blockers: { entry: followups.PyObject; fingerprint: string; reset: string | null }[];
  hold?: { ref: string; holdRef: string; entries: readonly Row[] };
};
const str = (e: Row, key: string, fallback = "") =>
  models.truthy(e.get(key)) ? followups.scalarText(e.get(key)) : fallback;
function done(a: ld.LandArgs, all: Row[], refs: string[], lead = "then clear it with") {
  const [clear, choose, manual] = [new Array<string>(), new Array<string>(), new Array<string>()];
  for (const ref of new Set(refs)) {
    const entries = all.filter((e) => e.get("ref") === ref);
    const kinds = entries.filter((e) => !ld.isLandFollowup(e)).map((e) => str(e, "kind", "other"));
    const short = ref.length <= 40 ? ref : ref.slice(0, 37) + "...";
    if (kinds.length) {
      manual.push(`${shellQuote(short)} (also has ${[...new Set(kinds)].join(", ")})`);
      continue;
    }
    const args = ref.startsWith("-") ? [`--done=${ref}`] : ["--done", ref];
    const command = ld.orchCommand(a, "followups", args, ["assets", "ledger"]);
    (entries.length > 1 ? choose : clear).push(command);
  }
  const parts = [];
  if (clear.length) parts.push(`${lead} ${clear.join("; ")}`);
  if (choose.length) parts.push("list the choices with " + choose.join("; "));
  if (manual.length)
    parts.push("remove only the review entry of " + manual.join(", ") + " in assets.yaml");
  return parts.length ? parts.join("; ") : lead.replace(" with", "");
}
export function planFollowups(ctx: FollowupContext): FollowupPlan {
  const raw = ctx.assets.get("followups");
  const pref = preference(ctx.assets, "land_hold_hours");
  const all = Array.isArray(raw) ? raw.filter((e): e is Row => e instanceof Map) : [];
  const ref = ld.optStr(ctx.a, "ref") ?? "";
  const classify = association(ctx, ref);
  const matches: Match[] = [];
  const held: Match[] = [];
  for (const row of all) {
    if (!ld.isLandFollowup(row)) continue;
    const entry = match(row);
    const scope = classify(entry[1]);
    if (scope === "match") matches.push(entry);
    else if (scope === "hold") held.push(entry);
  }
  const plan: FollowupPlan = {
    catalog: ctx.catalog(),
    holdHours: typeof pref === "number" && pref >= 0 ? pref : 4,
    followups: matches.map(receiptFollowup),
    lines: [],
    blockers: [],
  };
  if (matches.length) decide(ctx, plan, all, matches);
  if (held.length > 0) {
    const holdRef = held[0]?.[1] ?? "";
    const entries = all.filter((e) => followups.scalarText(e.get("ref") ?? "") === holdRef);
    const { lines, action } = holdHints(ctx, ref, holdRef, entries);
    for (const [row] of held) block(plan, row, null);
    plan.lines = lines;
    plan.reason = "followup-association";
    plan.action = action;
    plan.hold = { ref, holdRef, entries };
  }
  return plan;
}
const match = (row: Row): Match => [row, followups.scalarText(row.get("ref") ?? "")];
function followupScalar(parent: object, key: string, value: unknown): unknown {
  if (isWholeDecimal(parent, key))
    throw new models.Defer("a followup contains an integral decimal");
  return value;
}
const receiptFollowup = ([row, ref]: Match): FollowupTuple => [
  ld.yamlToPlain(row, followupScalar) as Record<string, unknown>,
  ref,
];
function block(plan: FollowupPlan, row: Row, reset: string | null): void {
  const entry = followups.toGatePy(row);
  plan.blockers.push({ entry, fingerprint: gateFollowup(entry), reset });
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
    const label = followups.needLabel(need, available, exposed);
    needs.add(label);
    let status = matched ? "renews unknown" : "no matching model offered";
    if (usable) {
      status = "usable now";
      ready.push(stored);
      block(plan, e, null);
    } else if (reset) {
      status = `renews ${resetText(reset)}`;
      if (reset.ms <= now.ms + plan.holdHours * 3_600_000) {
        if (!soon || reset.ms < soon.ms) soon = reset;
        block(plan, e, resetText(reset, 0, true));
      } else if (!later || reset.ms < later.reset.ms) later = { reset, label, stored };
    }
    const line = `followup: ${str(e, "kind")} ${strip(stored)} needs ${label} — ${status} (${followups.followupOrigin(e)}); ${done(a, all, [stored], "if complete, clear it with")}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  plan.lines = details(counts, ready.length > 0, a["full"] === true);
  if (ready.length > 0) {
    plan.lines.push(selectCommand(a));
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
function selectCommand(a: ld.LandArgs) {
  const args = ["--role", "reviewer", "--ref", String(a["ref"])];
  args.push("--complexity", "<complexity>", "--risk", String(a["risk"]));
  const offered = ld.optStr(a, "available") ?? "";
  const discovery = offered === "" ? "<available>" : offered;
  args.push("--implementer", "<implementer-model>", "--available", discovery);
  const hint = offered === "" ? " # fill <available> with discovered provider:model pairs" : "";
  return `run: ${ld.orchCommand(a, "select", args, ["assets", "catalog"])}${hint}`;
}
function details(counts: Map<string, number>, ready: boolean, full: boolean) {
  const lines = [...counts].map(([line, n]) => (n > 1 ? `${line} (×${n})` : line));
  if (ready && !full && lines.length > 1)
    return [`${lines.find((line) => line.includes(" — usable now ("))}; ${more(lines.length - 1)}`];
  return followups.cap(lines, full);
}
export function followupPorts<G extends Pick<import("./node-review-context.ts").GateLike, "hold">>(
  fu: FollowupPlan | undefined,
  gate: G,
  inputs: Record<string, unknown>,
  emit: (line: string) => void,
  replay?: ld.LandArgs,
  ctx?: FollowupContext,
): Pick<ApprovedLandingPorts, "followupInputs" | "followupDecision"> {
  return {
    followupInputs: (catalog) => {
      return {
        exposed: [],
        hold: fu?.reason,
        catalog: catalog ?? fu?.catalog,
        holdHours: fu?.holdHours ?? 4,
        allFollowups: [],
        followups: fu?.followups ?? [],
      };
    },
    followupDecision: ({ approve }) => {
      if (fu?.reason) {
        const rendered =
          fu.hold && ctx && replay
            ? holdHints({ ...ctx, a: replay }, fu.hold.ref, fu.hold.holdRef, fu.hold.entries)
            : { lines: fu.lines, action: fu.action };
        inputs["blocking_followups"] = fu.blockers.map((b) => [b.fingerprint, b.reset]);
        gate.hold(
          fu.reason,
          undefined,
          undefined,
          undefined,
          undefined,
          fu.blockers.map((b) => b.entry),
        );
        rendered.lines.forEach(emit);
        return { stop: ld.hold(fu.reason, rendered.action ?? null, false) };
      }
      fu?.lines.forEach(emit);
      return approve(fu?.action);
    },
  };
}
