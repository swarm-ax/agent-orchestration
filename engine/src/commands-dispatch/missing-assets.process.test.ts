import { rmSync } from "node:fs";
import { join } from "node:path";

import { flags, runCases } from "./verdict-harness.process.test.ts";

const withoutAssets = {
  env: { AO_LEDGER_CACHE: "0", AO_OFFLINE: "1", GIT_ALLOW_PROTOCOL: "" },
  prepare: ({ work }: { work: string }) => rmSync(join(work, "../home/assets.yaml")),
  strictState: true,
};

await runCases([
  {
    ...withoutAssets,
    name: "binds a receipt when the optional assets file is absent",
    oracleExitCode: 0,
  },
  {
    ...withoutAssets,
    name: "records an unverified direct observation without an assets file",
    args: flags({
      "--ref": "example",
      "--selection": null,
      "--expected": "claude:claude-opus-5-5@high",
      "--worker-run": null,
      "--service-tier": null,
    }),
    oracleExitCode: 0,
  },
]);
