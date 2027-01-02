// Shared fixtures for the split `escalate-advisories*.process.test.ts` suites.
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { ledgerRow, replace, type Case, type Edit } from "./escalate-harness.process.test.ts";

export type Fields = Record<string, unknown>;

export const all =
  (...edits: Edit[]): Edit =>
  (config) => {
    for (const edit of edits) edit(config);
  };

export const replaceIn = replace;
export const row = ledgerRow;

const forge = (route?: string, path = "maintainers/orchard"): Fields => ({
  version: 1,
  authority: "github.com",
  repo_path: path,
  kind: "pr",
  item_id: "41",
  proof: { fetch: `github.com/${path}`, ...(route === undefined ? {} : { route }) },
});

export const PULL = { ref: "github.com-maintainers-orchard#41", ref_identity: forge() };
export const URL_PULL = {
  ref: "https:-github.com-maintainers-orchard-pull-41",
  ref_identity: forge("pull"),
};
export const MEADOW = {
  repo: "meadow",
  ref: "github.com-acme-meadow#41",
  ref_identity: forge(undefined, "acme/meadow"),
};

export const round = (fields: Fields): Edit =>
  row({
    event: "review-round",
    run_id: "review-1",
    result: "findings",
    implementer: "gpt-6-2-sol",
    reviewer: "claude-opus-5-5",
    finding_classes: { "regression-vs-base": 2 },
    ...fields,
  });

export const capped = all(
  ...["review-1", "review-2", "review-3"].map((run) => round({ ...PULL, run_id: run })),
);

export const cooling = row({
  event: "capacity",
  provider: "claude",
  model: "claude-opus-5-5",
  step: 0,
  until: "2099-01-01T00:00:00+00:00",
});

export const orchestrator: Record<string, string | null> = {
  "--role": "orchestrator",
  "--coordination": "1",
  "--complexity": null,
  "--risk": null,
};
export const reviewer: Record<string, string | null> = {
  "--role": "reviewer",
  "--implementer": "claude-haiku-5-5",
};
export const typed: Record<string, string | null> = { "--ref": "#41" };
export const same = "advisory: #41 (cap) current=same shadow=unresolved\n";
export const distinct = "advisory: #41 (cap) current=distinct shadow=unresolved\n";

export const url = (path: string): string => `https://github.com/${path}/pull/41`;
export const own = url("maintainers/orchard");
export const other = url("acme/meadow");
export const forgeRef = "github.com/maintainers/orchard#41";

const root = new URL("../../../", import.meta.url).pathname;

export const spare: Edit = (config) => {
  const to = join(config, "../../../orchard/spare");
  mkdirSync(to);
  for (const name of ["assets.yaml", "ledger.jsonl"])
    copyFileSync(join(config, name), join(to, name));
};

export const ASSETS = ["--assets", "spare/assets.yaml"] as const;
export const LEDGER = ["--ledger=./spare/ledger.jsonl"] as const;
export const CATALOG = [
  "--catalog",
  join(root, "skills/agent-orchestration/catalog.yaml"),
] as const;
export const noEscalation = replaceIn(
  "assets.yaml",
  "preferences:",
  "preferences:\n  orchestrator: {max_escalations: 0}",
);
export const CAP =
  "action: run orch.py review-round --cap --ref 'github.com-maintainers-orchard#41'";
export const repeated = [
  ["no path flag", [], ""],
  ["--ledger", LEDGER, " --ledger ./spare/ledger.jsonl"],
  ["--assets", ASSETS, " --assets spare/assets.yaml"],
  ["both", [...LEDGER, ...ASSETS], " --assets spare/assets.yaml --ledger ./spare/ledger.jsonl"],
  ["--catalog", CATALOG, ` --catalog ${CATALOG[1]}`],
] as const;

export const LABEL_ROUNDS: Record<string, Fields> = {
  n: { ref: "pr-41" },
  i: {
    ref: "pr-41",
    ref_identity: {
      version: 1,
      kind: "local",
      namespace: "orchard",
      local_id: "pr-41",
      external: "unverified",
    },
  },
  f: { ref: "pr-41", repo: "meadow" },
};
export const labelRounds = (history: string): Edit =>
  all(
    ...Array.from(history, (kind, at) => round({ ...LABEL_ROUNDS[kind], run_id: `review-${at}` })),
  );
export const pr41: Record<string, string | null> = { "--ref": "pr-41" };
export const unresolved = (current: string): string =>
  `advisory: pr-41 (cap) current=${current} shadow=unresolved\n`;

export function localHistoryCases(entries: readonly (readonly [string, string])[]): Case[] {
  return entries.flatMap(([history, current]) => {
    const atCap = history.replaceAll("f", "").length >= 3;
    return Object.entries({ implementer: {}, reviewer, orchestrator }).map(
      ([role, flags]): Case => {
        const held = atCap && role !== "orchestrator";
        return {
          name: `${role}: a label whose rounds are ${history}`,
          edit: labelRounds(history),
          flags: { ...pr41, ...flags },
          ...(held ? { code: 3 } : {}),
          says: `${current === "" ? "" : unresolved(current)}${held ? "action: run orch.py review-round --cap --ref pr-41" : "escalate:"}`,
        };
      },
    );
  });
}

const near = ["pr-41-fix", "41-fix", "pr-410", "#41", "41", "PR-41", "pr_41", "meadow#41"];

export function resemblingCases(repo: Record<string, string>): Case[] {
  return near.flatMap((ref) =>
    (["", "n", "f"] as const).map((after): Case => ({
      name: `a label after ${"repo" in repo ? "another repository's" : "an own"} ${ref} ${after}`,
      edit: all(round({ ref, ...repo }), labelRounds(after)),
      flags: pr41,
      ...("repo" in repo || ref === "pr-410" ? {} : { reason: "other rows name the pull request" }),
    })),
  );
}
