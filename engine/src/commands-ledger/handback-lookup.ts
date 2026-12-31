import { dirname, join, resolve } from "node:path";

import { repoKey } from "../commands/landing/identity.ts";
import { flagStamp } from "../commands/ledger/clock.ts";
import { namedLedger } from "../commands/ledger/log-assets.ts";
import type { YamlMap } from "../core/entry.ts";
import { text } from "./argv.ts";
import { handbackCheckout, handbackRef } from "./handback-checkout.ts";
import { autoClassify, preferenceInt } from "./handback-intake-ctx.ts";
import type { ReportRequest } from "./handback-report.ts";
import type { LedgerEnv } from "./types.ts";

export type HandbackLookup = {
  options: YamlMap;
  alias: (name: string) => string;
  repo: string;
  ref: string;
  ledger: string;
  hours: number;
  limit: number;
  auto: boolean;
  now: number;
};

export function handbackLookup(
  env: LedgerEnv,
  request: ReportRequest,
): Omit<HandbackLookup, "now"> & { now: number | undefined } {
  const { flags, ref: raw, assets } = request;
  const options = assets?.assets ?? new Map();
  const alias = assets?.repoKey ?? ((name: string) => name);
  const explicit = request.repo ?? "";
  const checkout = () => handbackCheckout(env, request.repoDir);
  const repo =
    explicit === "" ? (request.ledgerRepo(checkout().cwd) ?? "") : alias(repoKey(explicit));
  const ref = handbackRef(raw, checkout);
  const ledger =
    namedLedger(text(flags, "--ledger"), env.cwd) ??
    join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl");
  // As Python's `_process_option`: a value of another kind, empty ones included, takes the default.
  const hours = preferenceInt(options, "select.early_handback_window_hours", 1, 24);
  const limit = preferenceInt(options, "select.early_handback_limit", 0, 2);
  const auto = autoClassify(options);
  const stamp = text(flags, "--now");
  const now = stamp === "" ? undefined : Date.parse(flagStamp(stamp)) * 1000;
  return { options, alias, repo, ref, ledger, hours, limit, auto, now };
}
