// Seeded remote URLs through `_landing_remote_repo` and the port (B6f0, design R1-R6).
import assert from "node:assert/strict";
import { test } from "node:test";

import { strip } from "../../../core/yaml.ts";
import { landingRemoteRepo } from "./entry.ts";
import { DEFERRED, generator, ported, python, remoteUrl } from "./remotes-harness.process.test.ts";

void test("3,000 seeded remote URLs name the repository `_landing_remote_repo` names (R1-R6)", () => {
  const gen = generator(617_60);
  const urls = Array.from({ length: 3000 }, () => remoteUrl(gen));
  // `fetch_repositories` strips the URL Git prints before it reads it.
  const expected = python(urls.map((url) => ["url", url]));
  let deferred = 0;
  const seen = new Set<string>();
  for (const [index, url] of urls.entries()) {
    const actual = ported(() => landingRemoteRepo(strip(url)));
    if (actual === DEFERRED) {
      deferred++;
      continue;
    }
    assert.equal(actual, expected[index], JSON.stringify(url));
    seen.add(actual === null ? "none" : actual.startsWith("github.com/") ? "github" : "other");
  }
  assert.ok(deferred < 150, `${deferred} of 3000 deferred`);
  assert.ok(deferred > 0, "no URL took a deferred path");
  assert.deepEqual([...seen].sort(), ["github", "none", "other"]);
});
