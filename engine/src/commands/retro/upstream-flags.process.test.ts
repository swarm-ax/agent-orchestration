import { join } from "node:path";

import {
  BOUND,
  c,
  later,
  register,
  seedRetroLock,
  timed,
  TRACKER,
  via,
} from "./harness.process.test.ts";

// `--assets` on the `retro-check --upstream` route.
const ALT = ["--assets", "alt/assets.yaml"];
const bound = {
  files: { "alt/ledger.jsonl": BOUND },
  prepare: (box: Parameters<typeof seedRetroLock>[0]) => seedRetroLock(box, join(box.work, "alt")),
};
await register([
  c("upstream --assets reads the ledger beside it", via(...ALT), bound),
  c("upstream --assets with --now asks for approval", timed(...ALT), bound),
  c("upstream --assets with --now and an issue", timed(...ALT, "--upstream-issue", TRACKER), {
    ...bound,
    ...later,
  }),
  c("upstream without --assets", via(), { ledger: BOUND, prepare: seedRetroLock }),
  c("upstream --assets blank", via("--assets", " ")),
  c("upstream --assets without a value", via("--assets")),
  // Python opens the assets path as typed: a trailing `/` demands a directory there.
  ...["alt/assets.yaml/", "alt/assets.yaml/.", "alt/file/../assets.yaml"].map((shape) =>
    c(`upstream --assets ${shape}`, via("--assets", shape), {
      files: { ...bound.files, "alt/assets.yaml": "preferences: {}\n", "alt/file": "x\n" },
      ...later,
    }),
  ),
  c("upstream --assets through a linked directory", via("--assets", "link/assets.yaml"), {
    ...bound,
    links: { work: { link: "alt" } },
    ...later,
  }),
  c("upstream --ledger", via("--ledger", "alt/ledger.jsonl"), later),
  c("upstream --full", via("--full"), later),
]);
