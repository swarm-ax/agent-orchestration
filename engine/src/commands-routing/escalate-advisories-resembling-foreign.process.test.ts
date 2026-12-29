// Rounds whose ref only resembles the label `pr-41` in another repository (`meadow`).
import { resemblingCases } from "./escalate-advisories.fixture.ts";
import { runCases } from "./escalate-harness.process.test.ts";

runCases(resemblingCases({ repo: "meadow" }));
