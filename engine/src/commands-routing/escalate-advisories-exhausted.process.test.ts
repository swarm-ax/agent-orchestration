// Unproven refs defer when an advisory is due; exhausted and unset-asset calls repeat path flags.
import { rmSync } from "node:fs";
import { join } from "node:path";

import {
  ASSETS,
  CAP,
  CATALOG,
  LEDGER,
  MEADOW,
  PULL,
  URL_PULL,
  all,
  capped,
  forgeRef,
  noEscalation,
  orchestrator,
  other,
  own,
  repeated,
  replaceIn,
  round,
  spare,
  url,
} from "./escalate-advisories.fixture.ts";
import { runCases, type Case } from "./escalate-harness.process.test.ts";

/** The refs Python must judge keep going to it, with no lock and no row, when an advisory is due. */
const unproven = [
  [other, "no remote proves the ref"],
  [`${other}/`, "escalation ref or checkout"],
  [`${own}/`, "escalation ref or checkout"],
  [`${own}?a=1`, "a URL can draw an advisory"],
  [`${own}#about`, "a URL can draw an advisory"],
  [own.replace("github.com", "GitHub.com"), "escalation ref or checkout"],
  [url("maintainers/orchard.git"), "ref form needs the claim rules"],
  ["github.com/acme/meadow#41", "no remote proves the ref"],
].map(([ref = "", reason = ""]): Case => ({
  name: `${ref} needs Python though rounds draw an advisory`,
  edit: all(round(PULL), round({ ...MEADOW, run_id: "review-2" })),
  flags: { "--ref": ref },
  reason,
}));

/** With no escalation and no review round left to spend, the friction command names the recorded ref. */
const exhausted = (
  [
    ["a URL whose round uses the forge ref", [PULL], own, "'github.com-maintainers-orchard#41'"],
    ["a forge ref whose round uses the URL", [URL_PULL], forgeRef, URL_PULL.ref],
    ["a URL recorded alike", [URL_PULL], own, own],
    ["a URL without rounds", [{ ref: "item-7" }], own, own],
    ["a URL whose last round uses it", [PULL, URL_PULL], own, own],
  ] as const
).flatMap(([name, rounds, ref, printed]) =>
  [{}, orchestrator].map((flags): Case => ({
    name: `the friction command of ${"--role" in flags ? "an orchestrator" : "a worker"} on ${name}`,
    edit: all(
      ...rounds.map((fields, run) => round({ ...fields, run_id: `review-${run}` })),
      noEscalation,
      replaceIn("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
      spare,
    ),
    flags: { ...flags, "--ref": ref },
    append: [...LEDGER, ...ASSETS, ...CATALOG],
    code: 3,
    says: `--ref ${printed} --assets spare/assets.yaml --ledger ./spare/ledger.jsonl --note`,
  })),
);

/** The verification command of a switch repeats the catalog too. */
const switched: Case = {
  name: "the verification command repeats every path flag",
  edit: spare,
  append: [...LEDGER, ...ASSETS, ...CATALOG],
  says: ` --catalog ${CATALOG[1]} --ledger ./spare/ledger.jsonl --observed`,
};

/** A host without an assets file repeats them alike. */
const unset: Case[] = repeated.slice(0, 2).map(([name, append, tail]) => ({
  name: `worker without an assets file at the cap: the command repeats ${name}`,
  edit: all(capped, spare, (config) => {
    rmSync(join(config, "assets.yaml"));
  }),
  flags: { "--ref": own, "--run-id": null },
  append,
  code: 3,
  quiet: true,
  says: `${CAP} --repo-name orchard${tail}\n`,
}));

runCases([...unproven, ...unset, ...exhausted, switched]);
