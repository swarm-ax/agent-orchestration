import { singleRows } from "./direct-final-fields.fixture.ts";
import { runRows } from "./direct-final-harness.process.test.ts";

// Each malformed effort or service tier field of the observation on an explicit
// final turn without a receipt (B11a, #3495); one share of `direct-final-fields.fixture.ts`. An
// answer matches `orch.py` byte for byte, files included; a defer writes nothing.

await runRows("final claim fields", singleRows(["effort", "service_tier"]));
