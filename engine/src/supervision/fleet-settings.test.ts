// Fleet supervisor settings (#615): every `preferences.fleet.*` key has a default, an override
// and a kill switch; a bad value keeps the default and names its repair.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAssets } from "../core/assets.ts";
import { fleetSettings } from "./entry.ts";

const FILE = "/cfg/agent-orchestration/assets.yaml";
const HOME = "/home/someone";

function settings(fleet: string, env: Record<string, string> = {}) {
  const loaded = parseAssets(`preferences:\n  fleet:\n${fleet}`, FILE);
  assert.ok(loaded.ok);
  return fleetSettings(loaded.assets, FILE, env, HOME);
}

void test("defaults: the supervisor is off, one plans dir next to assets.yaml, top 20, 4000 tokens", () => {
  const loaded = parseAssets("preferences: {}\n", FILE);
  assert.ok(loaded.ok);
  assert.deepEqual(fleetSettings(loaded.assets, FILE, {}, HOME), {
    enabled: false,
    plansDirs: ["/cfg/agent-orchestration/plans"],
    topK: 20,
    maxTokens: 4000,
    notes: [],
  });
  assert.deepEqual(settings("    supervisor: null\n    supervisor_plans_dirs: null\n"), {
    enabled: false,
    plansDirs: ["/cfg/agent-orchestration/plans"],
    topK: 20,
    maxTokens: 4000,
    notes: [],
  });
});

void test("overrides: on, ~/ and absolute plans dirs once each, and lower digest bounds", () => {
  const yaml = [
    "    supervisor: on",
    "    supervisor_plans_dirs: [~/a/plans, /srv/b/plans/, /srv/b/plans, /srv/c/../c]",
    "    exception_digest_top_k: 50",
    "    exception_digest_max_tokens: 500",
    "",
  ].join("\n");
  assert.deepEqual(settings(yaml), {
    enabled: true,
    plansDirs: [`${HOME}/a/plans`, "/srv/b/plans", "/srv/c"],
    topK: 50,
    maxTokens: 500,
    notes: [],
  });
});

void test("~/ paths stay under home: one that leaves it through .., ~ and ~user are notes", () => {
  const read = settings(
    '    supervisor_plans_dirs: [~//plans, "~///x/", ~/a/../b, ~/../other, ~/a/../../b, "~", ~user/x]\n',
  );
  assert.ok("plansDirs" in read);
  assert.deepEqual(read.plansDirs, [`${HOME}/plans`, `${HOME}/x`, `${HOME}/b`]);
  assert.deepEqual(
    read.notes,
    [3, 4, 5, 6].map(
      (index) =>
        `skipped preferences.fleet.supervisor_plans_dirs[${index}]: use an absolute path or a ~/ path under home`,
    ),
  );
});

function enabled(fleet: string, env: Record<string, string>): boolean {
  const read = settings(fleet, env);
  assert.ok("enabled" in read);
  return read.enabled;
}

void test("kill switches: AO_FLEET_SUPERVISOR overrides the key both ways, AO_SUPERVISION=0 wins", () => {
  assert.equal(enabled("    supervisor: on\n", { AO_FLEET_SUPERVISOR: "off" }), false);
  assert.equal(enabled("    supervisor: off\n", { AO_FLEET_SUPERVISOR: "on" }), true);
  assert.equal(enabled("    supervisor: on\n", { AO_FLEET_SUPERVISOR: "" }), true);
  const env = { AO_FLEET_SUPERVISOR: "on", AO_SUPERVISION: "0" };
  assert.equal(enabled("    supervisor: on\n", env), false);
  for (const value of ["bogus", "ON", "1", "true"])
    assert.deepEqual(settings("    supervisor: on\n", { AO_FLEET_SUPERVISOR: value }), {
      error: "set AO_FLEET_SUPERVISOR to on or off",
    });
});

void test("bad values keep the default with one repair note each", () => {
  const yaml = [
    "    supervisor: yes please",
    "    exception_digest_top_k: 51",
    "    exception_digest_max_tokens: 4001",
    "",
  ].join("\n");
  assert.deepEqual(settings(yaml), {
    enabled: false,
    plansDirs: ["/cfg/agent-orchestration/plans"],
    topK: 20,
    maxTokens: 4000,
    notes: [
      "set preferences.fleet.supervisor to on or off; using off",
      "set preferences.fleet.exception_digest_top_k to an integer from 1 to 50; using 20",
      "set preferences.fleet.exception_digest_max_tokens to an integer from 500 to 4000; using 4000",
    ],
  });
  for (const value of ["0", "1.5", '"20"', "true", "[]"]) {
    const read = settings(`    exception_digest_top_k: ${value}\n`);
    assert.ok("topK" in read);
    assert.deepEqual([read.topK, read.notes.length], [20, 1], value);
  }
  for (const value of ["499", "-1", "big"]) {
    const read = settings(`    exception_digest_max_tokens: ${value}\n`);
    assert.ok("maxTokens" in read);
    assert.deepEqual([read.maxTokens, read.notes.length], [4000, 1], value);
  }
});

void test("plans dirs: an empty or non-list value uses the default, bad entries are skipped visibly", () => {
  const fallback = ["/cfg/agent-orchestration/plans"];
  const repair =
    "set preferences.fleet.supervisor_plans_dirs to a non-empty list of absolute or ~/ paths; using /cfg/agent-orchestration/plans";
  for (const value of ["[]", "/srv/plans", "{a: b}", "7"]) {
    const read = settings(`    supervisor_plans_dirs: ${value}\n`);
    assert.ok("plansDirs" in read);
    assert.deepEqual([read.plansDirs, read.notes], [fallback, [repair]], value);
  }
  const read = settings(
    '    supervisor_plans_dirs: [relative/plans, ~, 3, "", ~other/x, /srv/ok]\n',
  );
  assert.ok("plansDirs" in read);
  assert.deepEqual(read.plansDirs, ["/srv/ok"]);
  assert.deepEqual(
    read.notes,
    [0, 1, 2, 3, 4].map(
      (index) =>
        `skipped preferences.fleet.supervisor_plans_dirs[${index}]: use an absolute path or a ~/ path under home`,
    ),
  );
  const none = settings("    supervisor_plans_dirs: [relative]\n");
  assert.ok("plansDirs" in none);
  assert.deepEqual(none.plansDirs, fallback);
});

void test("at most 64 plans dirs are supervised; the rest are a note", () => {
  const dirs = Array.from({ length: 70 }, (_, index) => `/srv/p${index}`);
  const read = settings(`    supervisor_plans_dirs: [${dirs.join(", ")}]\n`);
  assert.ok("plansDirs" in read);
  assert.deepEqual(read.plansDirs, dirs.slice(0, 64));
  assert.deepEqual(read.notes, [
    "supervising the first 64 of 70 preferences.fleet.supervisor_plans_dirs; remove the rest",
  ]);
});
