import { pyRepr } from "../../core/policy-text.ts";
import { strip } from "../../core/yaml.ts";
import { readAvailableSnapshot } from "../../host/available-snapshot.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import type { BridgeAvailability, ProbeDiscovery } from "./probe-live-args.ts";

const nonPrintable = pythonRegex(String.raw`[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}`);

export function resolveProbeOffers(
  raw: string | undefined,
  cwd: string,
  bridged?: BridgeAvailability,
): ProbeDiscovery {
  if (raw === undefined) return { kind: "omitted" };
  if (!raw.startsWith("@"))
    return { kind: "inline", pairs: raw.split(",").map(strip).filter(Boolean) };
  if (bridged?.ok === false && bridged.defer === true) deferNow(bridged.reason);
  const snapshot = readAvailableSnapshot(raw, cwd);
  if (bridged !== undefined && JSON.stringify(bridged) !== JSON.stringify(snapshot))
    deferNow("discovery file changed after bridge admission");
  if (snapshot.ok)
    return { kind: snapshot.capabilities ? "capabilities" : "text", pairs: snapshot.pairs };
  if (snapshot.defer === true) deferNow(snapshot.reason);
  const bad = snapshot.reason;
  const shown = nonPrintable.test(bad) ? pyRepr(bad) : bad;
  finish(
    handled(1, [
      `error: --available file ${shown}${bad.endsWith(")") ? "" : " is not readable"}`,
      "error: 1 problem(s); action: fix --available (comma-separated <provider>:<model-id> pairs, or @<readable file>) and rerun probe",
    ]),
  );
}
