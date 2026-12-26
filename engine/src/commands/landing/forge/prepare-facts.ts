// `PreflightFacts.prepare`: `_prepare_landing` from the live range read (F9.1-F9.10) through P10
// (F9.11-F9.15), on a copy of the namespace that comes back only when both finish. A `ValueError`
// becomes the landing's error, with the recovery the copy holds as Python's `a._landing_recovery`.
import type { LandArgs } from "../command.ts";
import type { JsonObject, Prepared } from "../ports.ts";
import { LandingError } from "../stop.ts";
import { PendingRequiredChecks, PyValueError } from "./errors.ts";
import type { LandingPreflight } from "./finish-ports.ts";
import { rangeOf, toPy } from "./landing-adapter.ts";
import { prepareRange, type PreparePorts } from "./prepare.ts";
import type { PyObject } from "./py-json.ts";
import { freshReceipt } from "./queue-text.ts";
import { readLandingRange, type RangeReadPorts } from "./range-read.ts";

/** The range read's ports, P10's, and the checkout. */
export interface PrepareFactsPorts {
  readonly range: RangeReadPorts;
  readonly git: PreparePorts;
  readonly repoDir: string;
}

/** `_prepare_landing` after P9: the namespace with the review range, the core's copy of the
 * range, and the `LandingPreflight` `_finish_landing` takes. */
export function preparedLanding(
  ports: PrepareFactsPorts,
  a: LandArgs,
  oneCall: boolean,
  saved: JsonObject | null,
): { readonly a: LandArgs; readonly prepared: Prepared; readonly preflight: LandingPreflight } {
  const draft: Record<string, unknown> = { ...a };
  const receipt = saved === null ? null : (toPy(saved) as PyObject);
  try {
    const { item, current } = readLandingRange(ports.range, draft, ports.repoDir, oneCall);
    // The core's copy of the range, made before P10 so that its defers come before any fetch.
    const state = rangeOf(current);
    const input = { repoDir: ports.repoDir, oneCall, item, current, saved: receipt };
    const coordinates = prepareRange(ports.git, draft, {
      ...input,
      freshReceipt: () => freshReceipt(draft),
    });
    return {
      a: draft,
      prepared: { item, state },
      preflight: { item, current, coordinates, saved: receipt },
    };
  } catch (error) {
    if (error instanceof PendingRequiredChecks || !(error instanceof PyValueError)) throw error;
    const recovery = draft["_landing_recovery"];
    throw new LandingError(error.message, typeof recovery === "string" ? recovery : undefined);
  }
}
