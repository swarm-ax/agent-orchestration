import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { merged, pull } from "./wait-fixture.ts";
import { watchHome } from "./watch-fixture.ts";

const cli = new URL("./cli.ts", import.meta.url).pathname;
// Force the optional-store path with a confirmed queue entry before the terminal read.
const queuedThenMerged = `
const responses = [${JSON.stringify(pull(5))}, ${JSON.stringify(pull(5, merged))}];
globalThis.fetch = () => Promise.resolve(Response.json(responses.shift()));
const { syncBuiltinESMExports } = await import("node:module");
const timers = (await import("node:timers/promises")).default;
timers.setTimeout = () => Promise.resolve();
syncBuiltinESMExports();
`;

for (const service of ["absent", "enabled"] as const) {
  void test(`wait works without SQLite when the queue-watch service is ${service}`, (t) => {
    const { env } = watchHome(t, service);
    const gh = join(env.HOME, "gh");
    writeFileSync(
      gh,
      "#!/bin/sh\n[ \"$*\" = 'auth token --hostname github.com' ] && printf 'fixture-token\\n'\n",
      { mode: 0o755 },
    );
    const { status, stdout, stderr, error } = spawnSync(
      process.execPath,
      [
        "--no-experimental-sqlite",
        "--import",
        `data:text/javascript,${encodeURIComponent(queuedThenMerged)}`,
        cli,
        "wait",
        "5",
        "--json",
      ],
      {
        env: {
          HOME: env.HOME,
          T3CODE_THREAD_ID: env.T3CODE_THREAD_ID,
          GITHUB_REPOSITORY: "o/r",
          PATH: [env.HOME, "/usr/bin", "/bin"].join(delimiter),
        },
        cwd: env.HOME,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.equal(error, undefined);
    assert.equal(status, 0, stderr);
    assert.equal((JSON.parse(stdout) as { outcome: string }).outcome, "merged");
    if (service === "absent") assert.equal(stderr, "");
    else assert.match(stderr, /queue-watch.*action:/u);
  });
}
