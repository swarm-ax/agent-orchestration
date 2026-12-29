// Rounds whose ref only resembles the label `pr-41` in this repository.
import { resemblingCases } from "./escalate-advisories.fixture.ts";
import { runCases } from "./escalate-harness.process.test.ts";

runCases(resemblingCases({}));
