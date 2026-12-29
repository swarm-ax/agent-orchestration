import { hasDroppedGitStateEnv, preference, type Policy } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { utf8Io } from "../../host/text.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { shellQuote } from "../../supervision/text.ts";
import { parseFlagsWith, type Flags } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { gateClock, gatePass, text, timestamp, type ProductionTime } from "./gate-pass.ts";
import {
  assetPath,
  checkoutPath,
  checkoutRefusal,
  patterns,
  policyAt,
  printable,
  productionAssetsSnapshot,
  rejectBlankPath,
  targetMatches,
  workingDirectory,
  type Scope,
} from "./host.ts";
import {
  createNumberSnapshot,
  ledgerRefusal,
  prodRemoteValue,
  rootOf,
  verifiedRemote,
} from "./landed.ts";

const spec = {
  command: "prod-check",
  valued: {
    "--repo": null,
    "--repo-dir": null,
    "--target": null,
    "--active-incident": null,
    "--observation-until": null,
    "--revision": null,
    "--remote": null,
    "--assets": null,
    "--now": null,
  },
  switches: ["--landed", "--plan-exception", "--window-approved", "--change-approved", "--full"],
  required: ["--target"],
  exclusive: [["--repo", "--repo-dir"]],
};

const answer = (code: number, action: string) => handled(code, [`action: ${action}`]);

function production(
  flags: Flags,
  scope: Scope,
  policy: Policy,
  repo: string,
  prod: string[],
  incident: string,
  until: ProductionTime | undefined,
): CommandResult {
  const numbers = createNumberSnapshot();
  const snapshot = productionAssetsSnapshot(scope.assetsPath, scope, numbers.hooks);
  const assets = snapshot.map;
  const windowMode =
    policy.fields.get("Prod-window-override") ?? preference(assets, "prod_window_override");
  const mode = policy.fields.get("Prod-changes") ?? preference(assets, "prod_changes");
  const clock = gateClock(flags, scope.env);
  const proof: string[] = [];
  const finish = (code: number, action: string, held?: { reason: string; policy: Policy }) => {
    const inputs = { mode, windowMode, incident, until, assets: snapshot };
    const notes = gatePass(flags, scope, repo, prod, clock, inputs, held);
    return handled(code, [...proof, ...notes, `action: ${action}`]);
  };
  const hold = (reason: string, action: string) => finish(3, action, { reason, policy });

  if (!flags.has("--landed") && !flags.has("--plan-exception") && incident === "")
    return hold(
      "pending-land",
      "wait for the carrying PR to land or record an explicit plan exception",
    );
  if (flags.has("--landed")) {
    const cliRemote = text(flags, "--remote");
    const policyRemote = policy.fields.get("Prod-remote");
    const landed = verifiedRemote(
      repo,
      scope.env,
      text(flags, "--revision") ?? "HEAD",
      cliRemote,
      policyRemote,
      cliRemote === undefined && policyRemote === undefined
        ? prodRemoteValue(assets, numbers)
        : undefined,
    );
    proof.push(landed.line);
    if (!landed.ok) return hold("landed-unverified", landed.action);
  }
  if (
    until !== undefined &&
    windowMode !== "allow" &&
    !flags.has("--window-approved") &&
    clock().value.micros < until.micros
  ) {
    const end = until.seconds;
    return hold(
      "observation-window",
      `observe until ${end} or ask the owner to shorten the window`,
    );
  }
  if (mode === "ask" && !flags.has("--change-approved"))
    return hold("prod-approval", "ask the owner to authorize the production change");
  return finish(
    0,
    mode === "direct-on-incident" && incident !== ""
      ? `act directly within incident ${cleanRef(incident)} and log the change`
      : "delegate with production scope, rollback, and required evidence",
  );
}

function splitLedgerFlag(argv: readonly string[]): { clean: string[]; unknown: string[] } {
  const clean: string[] = [];
  const unknown: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (token === "--ledger") {
      if (unknown.length > 0) deferNow("prod-check --ledger needs argparse");
      const value = argv[++at];
      if (value === undefined || !printable.test(value) || value.startsWith("-"))
        deferNow("prod-check --ledger needs argparse");
      unknown.push(token, value);
    } else if (token.startsWith("--ledger=")) {
      if (unknown.length > 0 || !printable.test(token))
        deferNow("prod-check --ledger needs argparse");
      unknown.push(token);
    } else clean.push(token);
  }
  return { clean, unknown };
}

function parseProdCheckFlags(
  argv: readonly string[],
  env: Scope["env"],
): { flags: Flags; unknown: string[] } {
  const { clean, unknown } = splitLedgerFlag(argv);
  if (unknown.length > 0 && !clean.some((t) => t === "--target" || t.startsWith("--target=")))
    deferNow("prod-check --ledger needs argparse");
  const rules = {
    token: (token: string) => {
      if (!printable.test(token)) deferNow("prod-check argument needs Python");
    },
    value: (value: string, flag: string) => {
      if (!printable.test(value)) return false;
      if (["--target", "--assets", "--repo", "--repo-dir"].includes(flag) && strip(value) === "")
        rejectBlankPath(flag, env);
      return true;
    },
  };
  const flags = parseFlagsWith(rules, spec, clean);
  return { flags, unknown };
}

function resolveRepoPolicy(
  initialRepo: string,
  hasSelected: boolean,
  env: Scope["env"],
): { repo: string; policy: Policy } {
  let repo = initialRepo;
  let policy = policyAt(repo);
  if (!policy.found && hasSelected) {
    const root = rootOf(repo, env);
    if (root !== repo) {
      repo = root;
      policy = policyAt(root);
    }
  }
  return { repo, policy };
}

/** Every decision and its gate telemetry; inputs the engine cannot read exactly defer first. */
export function runProdCheck(argv: readonly string[], scope: Scope): CommandResult {
  return guarded(() => {
    utf8Io(scope.env);
    const { flags, unknown } = parseProdCheckFlags(argv, scope.env);
    if (unknown.length > 0) return ledgerRefusal(unknown, scope.env);
    if (hasDroppedGitStateEnv(scope.env, []))
      return deferNow("Git state variables need Python before selecting repository policy");
    if (Object.keys(scope.env).some((name) => name.startsWith("GIT_TRACE")))
      return deferNow("prod-check Git tracing may write files");
    const selected = text(flags, "--repo-dir") ?? text(flags, "--repo");
    const cwd = workingDirectory(scope);
    const initialRepo =
      selected === undefined ? rootOf(cwd, scope.env) : checkoutPath(cwd, selected, scope.env);
    if (initialRepo === undefined) return checkoutRefusal(selected ?? "", argv, scope.env);
    const incident = strip(text(flags, "--active-incident") ?? "");
    if (flags.has("--active-incident") && incident === "")
      return answer(1, "provide the active incident ID with --active-incident or omit the flag");
    const rawUntil = text(flags, "--observation-until");
    const until = rawUntil === undefined ? undefined : timestamp(rawUntil);
    if (rawUntil !== undefined && until?.offset !== true)
      return answer(1, "pass an ISO timestamp with a UTC offset to --observation-until");

    const { repo, policy } = resolveRepoPolicy(initialRepo, selected !== undefined, scope.env);
    const assets = text(flags, "--assets") ?? scope.assetsPath;
    const gateScope = { ...scope, assetsPath: assetPath(cwd, assets) };
    if (policy.errors.length > 0) {
      const held = { reason: "prod-policy", policy };
      const notes = gatePass(
        flags,
        gateScope,
        repo,
        undefined,
        gateClock(flags, scope.env),
        undefined,
        held,
      );
      const repair = `orch.py policy --check --repo-dir ${shellQuote(repo)}`;
      const action = `repair repo policy with ${repair} before classifying this target`;
      return handled(3, [...notes, `action: ${action}`]);
    }
    const target = text(flags, "--target") ?? "";
    const prod = patterns(policy.fields.get("Prod") ?? "");
    if (!prod.some((glob) => targetMatches(target, glob))) {
      const notes = gatePass(flags, gateScope, repo, prod, gateClock(flags, scope.env));
      return handled(0, [...notes, "action: apply the repository workflow for this target"]);
    }

    return production(flags, gateScope, policy, repo, prod, incident, until);
  });
}
