// Atomic `assets.yaml` resume follow-up recording for `orch.py defer --user-hold`.
import { resolve } from "node:path";

import { detectHarness, effectivePreference } from "../commands/assets/followups-actions.ts";
import { dateMs } from "../commands/assets/followups-archive.ts";
import { editFollowups } from "../commands/assets/followups-edit.ts";
import { stampUnseen, toGatePy, type PyObject } from "../commands/assets/followups-read.ts";
import { AssetsTargetError } from "../commands/assets/lock.ts";
import { editAssetsTransaction, resolveAssetsTarget } from "../commands/assets/transaction.ts";
import { parseYaml, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { poolNeed } from "../outcomes/need-offer.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const str = (v: YamlValue | undefined): string => (typeof v === "string" ? v : "");
const fusOf = (doc: YamlValue | null): YamlValue[] =>
  doc instanceof Map && Array.isArray(doc.get("followups"))
    ? (doc.get("followups") as YamlValue[])
    : [];
const isResume = (fu: YamlValue, ref: string): fu is YamlMap =>
  fu instanceof Map && fu.get("kind") === "resume" && str(fu.get("ref")) === ref;
export const isAssetsTargetError = (error: unknown): error is AssetsTargetError =>
  error instanceof AssetsTargetError;

export function recordResumeFollowup(
  env: RoutingEnv,
  assetsMap: YamlMap | null,
  assetsText: string,
  ref: string,
  canonNeeds: string,
  after: string | undefined,
  onRecovery: boolean,
  stamp: string,
  argv: readonly string[],
): {
  status: "in_place" | "recorded";
  line: string;
  assets: { map: YamlMap; text: string };
  followups: PyObject[];
} {
  const realAssets = resolveAssetsTarget(resolve(env.cwd, env.assetsPath));
  const durability = effectivePreference(
    assetsMap ?? new Map(),
    "daemon.durability",
    detectHarness(env.env),
  );
  if (durability !== undefined && durability !== "off" && durability !== "on")
    deferNow("unmodeled daemon.durability");
  const hasAfter = after !== undefined && after !== "";
  const desired = new Map<string, YamlValue>([
    ["kind", "resume"],
    ["ref", ref],
    ["needs", canonNeeds],
  ]);
  if (hasAfter) desired.set("after", after);
  if (onRecovery) desired.set("on_recovery", true);
  const afterTxt = hasAfter ? `, after ${after}` : "";
  const out = { status: "recorded" as "in_place" | "recorded", line: "", updatedText: assetsText };
  editAssetsTransaction(
    realAssets,
    ({ bytes }) => {
      const text = bytes.toString("utf8");
      const parsed = parseYaml(text);
      if (parsed !== null && !(parsed instanceof Map)) deferNow("assets is not a mapping");
      const existing = fusOf(parsed).find((fu): fu is YamlMap => isResume(fu, ref));
      const keys =
        existing === undefined
          ? []
          : [...existing.keys()].filter((k) => k !== "recorded_at" && k !== "seen_at");
      if (
        existing !== undefined &&
        dateMs(existing) !== undefined &&
        keys.length === desired.size &&
        keys.every((k) => desired.has(k) && existing.get(k) === desired.get(k))
      ) {
        out.status = "in_place";
        out.line = `followup already scheduled: [resume] ${ref} (needs ${canonNeeds}${afterTxt})`;
        out.updatedText = text;
        return undefined;
      }
      const res = editFollowups(text, stamp, (_assets, fus) => {
        stampUnseen(fus, stamp);
        const item = new Map<string, YamlValue>(desired);
        const rawNeed = str(item.get("needs"));
        if (rawNeed.toLowerCase().startsWith("provider:"))
          item.set(
            "needs",
            poolNeed(rawNeed, (id) => id),
          );
        item.set("recorded_at", stamp);
        const idx = fus.findIndex((e) => isResume(e, ref));
        if (idx >= 0) fus[idx] = item;
        else fus.push(item);
      });
      if (res.status !== "ok") deferNow(res.status === "defer" ? res.reason : res.message);
      out.updatedText = res.text;
      out.status = existing !== undefined ? "in_place" : "recorded";
      out.line = `followup ${existing !== undefined ? "updated" : "recorded"}: [resume] ${ref} (needs ${canonNeeds}${afterTxt})${existing !== undefined ? "; reschedule its wakeup" : ""}`;
      return res.changed ? Buffer.from(res.text, "utf8") : undefined;
    },
    { argv, durability: durability === "on" },
  );
  const afterAssets = parseYaml(out.updatedText);
  const followups: PyObject[] = fusOf(afterAssets)
    .filter(
      (e): e is YamlMap =>
        isResume(e, ref) &&
        (e.get("after") ?? null) === (after ?? null) &&
        e.get("needs") === canonNeeds,
    )
    .map(toGatePy);
  return {
    status: out.status,
    line: out.line,
    assets: { map: afterAssets instanceof Map ? afterAssets : new Map(), text: out.updatedText },
    followups,
  };
}
