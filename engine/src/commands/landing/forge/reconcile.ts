// F13, `orch_landing_queue_receipt.reconcile_merged_github_receipt`: a GitHub `--operation merge`
// with a queue receipt whose PR the merge queue already merged records the merge in the receipt
// and passes, under the target lock (the record and the pass: merged-receipt.ts).
import { given, optStr } from "../command.ts";
import type { LandArgs } from "../command.ts";
import { forgeRef, parseForgeItem } from "../forge-item.ts";
import type { ForgeItem } from "../forge-item.ts";
import { githubCanonical, refNamesTarget } from "../ref-target.ts";
import type { LandingStop } from "../stop.ts";
import { PyOSError, PyValueError } from "./errors.ts";
import * as markers from "./markers.ts";
import { recordMerged } from "./merged-receipt.ts";
import { isDict } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { sameItem } from "./py-value.ts";
import type { StatusPorts } from "./queue-ports.ts";

/** `core._read_json(path)` when it reads a dict, else null; a read error is null too. */
function receiptDict(ports: StatusPorts, path: string): PyObject | null {
  let saved: PyJson;
  try {
    saved = ports.files.readJson(path);
  } catch (error) {
    if (error instanceof PyOSError || error instanceof PyValueError) return null;
    throw error;
  }
  return isDict(saved) ? saved : null;
}

/** The v1 `land` queue receipt for `item`, its range full object names, `--head`/`--base` agreeing. */
function landReceipt(a: LandArgs, item: ForgeItem, saved: PyObject): boolean {
  const text = (key: string) => {
    const value = saved.get(key);
    return typeof value === "string" ? value : null;
  };
  const sha = (key: string) => markers.COMMIT_SHA.test(text(key) ?? "");
  const baseRef = text("base_ref");
  const agrees = (name: string) => {
    const flag = optStr(a, name);
    return flag === undefined || flag.toLowerCase() === text(name);
  };
  const ref = forgeRef(item);
  return (
    saved.get("version") === 1 &&
    saved.get("decision") === "land" &&
    saved.get("queue") === true &&
    saved.get("risk") === a["risk"] &&
    saved.get("target") === ref &&
    saved.get("repo") === item.repo &&
    saved.get("ref") === ref &&
    baseRef !== null &&
    !markers.pyBlank(baseRef) &&
    ["head", "base_tip", "base"].every(sha) &&
    agrees("head") &&
    agrees("base")
  );
}

/** The item of a GitHub receipt merge whose checkout has the forge repo and whose `--ref` names it. */
function mergedItem(ports: StatusPorts, a: LandArgs, repoDir: string): ForgeItem | null {
  const merge = a["adapter"] === "github" && a["operation"] === "merge";
  if (!merge || !given(a, "receipt") || !given(a, "target") || given(a, "write_receipt"))
    return null;
  if (given(a, "forge_state") || optStr(a, "now") !== undefined) return null;
  const item = parseForgeItem(githubCanonical(String(a["target"])));
  if (item === undefined || !ports.hasForgeRepo(repoDir, item.repo)) return null;
  return refNamesTarget(forgeRef(item), a["ref"]) ? item : null;
}

/** `reconcile_merged_github_receipt(core, a, repo_dir, gate)`: the stop, or null to go on. */
export function reconcileMergedGithubReceipt(
  ports: StatusPorts,
  a: LandArgs,
  repoDir: string,
): LandingStop | null {
  const item = mergedItem(ports, a, repoDir);
  if (item === null) return null;
  const { files, context } = ports;
  const path = markers.expandUser(String(a["receipt"]), context.env);
  const saved = receiptDict(ports, path);
  if (saved === null || !landReceipt(a, item, saved)) return null;
  const marker = markers.githubMarkerPath(files, a, saved, context);
  if (!markers.validGithubMarker(markers.readAttemptMarker(files, marker), saved)) return null;
  const ledger = markers.defaultLedger(files, a, context);
  const lock = markers.targetLockPath(files, ledger, saved.get("target") ?? null);
  return ports.locks.lock(lock, () => {
    const latest = receiptDict(ports, path);
    const found = markers.readAttemptMarker(files, marker);
    if (latest === null || !sameItem(latest, saved) || !markers.validGithubMarker(found, saved))
      return null;
    const named = { ...a, target: forgeRef(item) };
    return recordMerged(ports, named, {
      item,
      saved,
      marker,
      pending: found?.get("state") === "pending",
    });
  });
}
