import { dirname, join, resolve } from "node:path";

import { repoKey } from "../commands/landing/identity.ts";
import { flagStamp } from "../commands/ledger/clock.ts";
import { namedLedger } from "../commands/ledger/log-assets.ts";
import { preference } from "../core/assets.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { text } from "./argv.ts";
import { checkoutRoot } from "./checkout.ts";
import type { ReportRequest } from "./handback-report.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

type Lookup = {
  alias: (name: string) => string;
  repo: string;
  ref: string;
  ledger: string;
  hours: number;
  limit: number;
  auto: boolean;
  now: number;
};

export function handbackLookup(env: LedgerEnv, request: ReportRequest): Lookup {
  const { flags, ref: raw, assets } = request;
  const options = assets?.assets ?? new Map();
  if (options.has("harnesses")) deferNow("handback harness preferences need Python");
  const alias = assets?.repoKey ?? ((name: string) => name);
  const explicit = request.repo ?? "";
  const repo =
    explicit === ""
      ? (request.ledgerRepo(checkoutRoot(env) ?? env.cwd) ?? "")
      : alias(repoKey(explicit));
  const ref = lookupRef(raw);
  const ledger =
    namedLedger(text(flags, "--ledger"), env.cwd) ??
    join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl");
  const hours = preference(options, "select.early_handback_window_hours") ?? 24;
  const limit = preference(options, "select.early_handback_limit") ?? 2;
  const auto = preference(options, "handback.auto_classify") ?? true;
  if (typeof hours !== "number" || typeof limit !== "number" || typeof auto !== "boolean")
    deferNow("handback preferences need Python");
  const stamp = text(flags, "--now");
  const now = stamp === "" ? Date.now() * 1000 : Date.parse(flagStamp(stamp)) * 1000;
  return { alias, repo, ref, ledger, hours, limit, auto, now };
}

function lookupRef(raw: string): string {
  // A canonical forge item can also retain its identity if a checkout remote proves it.
  if (raw.includes("#") && raw.includes("/")) deferNow("handback forge receipt ref needs Python");
  return cleanRef(raw) ?? "";
}
