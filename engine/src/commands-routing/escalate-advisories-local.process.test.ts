// Local label `pr-41` advisories (first half of history matrix and friction/proven-PR cases).
import {
  PULL,
  all,
  forgeRef,
  labelRounds,
  localHistoryCases,
  pr41,
  replaceIn,
  round,
  unresolved,
} from "./escalate-advisories.fixture.ts";
import { runCases, type Case } from "./escalate-harness.process.test.ts";

const local: Case[] = [
  ...localHistoryCases([
    ["n", "same"],
    ["i", ""],
    ["f", "distinct"],
    ["nnn", "same"],
    ["iii", ""],
    ["inn", ""],
    ["nii", "same"],
  ]),
  {
    name: "the friction signal of a label carries its marks",
    edit: all(
      labelRounds("nf"),
      replaceIn("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
    ),
    flags: pr41,
    code: 3,
    says: `${unresolved("same")}escalation cap reached (0 of 0)`,
  },
  {
    name: "a label of another repository's round alone keeps its own ref in the friction command",
    edit: all(
      labelRounds("f"),
      replaceIn("assets.yaml", "preferences:", "preferences:\n  escalation: {max: 0}"),
    ),
    flags: pr41,
    code: 3,
    says: "--ref pr-41 --note",
  },
  {
    name: "a proven pull request with its own round and another repository's",
    edit: all(round(PULL), round({ ref: "pr-41", repo: "meadow", run_id: "review-2" })),
    flags: { "--ref": forgeRef },
    says: `advisory: ${forgeRef} (cap) current=distinct shadow=unresolved\nescalate:`,
  },
];

runCases(local);
