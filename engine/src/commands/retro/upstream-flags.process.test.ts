import { BOUND, c, later, register, timed, TRACKER, via } from "./harness.process.test.ts";

// `--assets` on the `retro-check --upstream` route.
const ALT = ["--assets", "alt/assets.yaml"];
const bound = { files: { "alt/ledger.jsonl": BOUND } };
await register([
  c("upstream --assets reads the ledger beside it", via(...ALT), bound),
  c("upstream --assets with --now asks for approval", timed(...ALT), bound),
  c("upstream --assets with --now and an issue", timed(...ALT, "--upstream-issue", TRACKER), {
    ...bound,
    ...later,
  }),
  c("upstream without --assets", via(), { ledger: BOUND }),
  c("upstream --assets blank", via("--assets", " ")),
  c("upstream --assets without a value", via("--assets")),
  c("upstream --ledger", via("--ledger", "alt/ledger.jsonl"), later),
  c("upstream --full", via("--full"), later),
]);
