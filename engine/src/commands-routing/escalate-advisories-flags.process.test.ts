// The cap command must read the ledger, assets and catalog this call read, not the default ones.
import {
  CAP,
  all,
  capped,
  forgeRef,
  noEscalation,
  orchestrator,
  own,
  repeated,
  reviewer,
  spare,
} from "./escalate-advisories.fixture.ts";
import { runCases, type Case } from "./escalate-harness.process.test.ts";

const continued = (
  [
    ["worker", {}, own],
    ["worker", {}, forgeRef],
    ["reviewer", reviewer, own],
    ["reviewer", reviewer, forgeRef],
    ["orchestrator with no escalation left", orchestrator, own],
    ["orchestrator with no escalation left", orchestrator, forgeRef],
  ] as const
).flatMap(([who, flags, ref]) =>
  repeated.map(([name, append, tail]): Case => ({
    name: `${who} at the cap of ${ref}: the command repeats ${name}`,
    edit: all(capped, noEscalation, spare),
    flags: { ...flags, "--ref": ref, "--run-id": null },
    append,
    code: 3,
    says: `${CAP} --repo-name orchard${tail}\n`,
  })),
);

runCases(continued);
