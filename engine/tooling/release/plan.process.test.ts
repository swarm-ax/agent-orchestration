import assert from "node:assert/strict";
import { test } from "node:test";

import { planRelease, type Plan, type Release } from "./plan.ts";
import {
  baseFiles,
  fixture,
  fixtureFragments,
  fragment,
  legacyRelease,
  LOG,
  PLUGIN,
  pluginJson,
  release0144,
  scratch,
  SKILL,
  skillHead,
  VERSIONS,
  type Scratch,
} from "./scratch-repo.process.test.ts";

const LOG_START = "# Orchestrator changelog\n\nIntro.\n\n## 1.2.3\n\n- Earlier.\n";

function released(plan: Plan): Release {
  if (plan.kind !== "release") assert.fail(`expected a release, got ${plan.kind}`);
  return plan;
}

function legacyStable(s: Scratch, version = "1.2.3") {
  const prev = s.commit({
    ...baseFiles(version, LOG_START),
    "changes/old-a.md": fragment("patch", "- Old a."),
    "changes/old-b.md": fragment("patch", "- Old b."),
  });
  const stable = s.commit(baseFiles(version, LOG_START), [prev], legacyRelease(version, prev));
  s.tag(`v${version}`, stable);
  return { prev, stable };
}

void test("rebuilds the version files and changelog of 0.144.3 byte for byte", (t) => {
  const { s, stable, cut } = release0144(t);
  const plan = released(planRelease(s.repo, cut, stable));
  assert.equal(plan.version, "0.144.3");
  assert.deepEqual(plan.fragments, Object.keys(fixtureFragments()));
  assert.deepEqual(Object.keys(plan.files).sort(), [PLUGIN, LOG, SKILL].sort());
  assert.equal(plan.files[SKILL], fixture("expected/skill-head.txt"));
  assert.equal(plan.files[PLUGIN], fixture("expected/plugin.txt"));
  assert.equal(plan.files[LOG], fixture("expected/changelog.txt"));
});

void test("a released or older commit is included and a later one without fragments has nothing", (t) => {
  const s = scratch(t);
  const { prev, stable } = legacyStable(s);
  const added = { "changes/feature.md": fragment("minor", "- Feature.") };
  const cut = s.commit({ ...baseFiles("1.2.3", LOG_START), ...added }, [stable]);
  assert.equal(released(planRelease(s.repo, cut, stable)).version, "1.3.0");
  assert.equal(released(planRelease(s.repo, cut, "v1.2.3")).stable, stable);
  const release = s.commit(
    baseFiles("1.3.0", LOG_START),
    [stable, cut],
    `Release v1.3.0 (cut ${cut})\n`,
  );
  assert.deepEqual(planRelease(s.repo, cut, release), { kind: "included", version: "1.3.0" });
  assert.deepEqual(planRelease(s.repo, prev, release), { kind: "included", version: "1.3.0" });
  const later = s.commit({ ...baseFiles("1.2.3", LOG_START), "README.md": "new\n" }, [cut]);
  assert.deepEqual(planRelease(s.repo, later, release), { kind: "nothing", version: "1.3.0" });
});

void test("counts a fragment once by its path, even when main edits it after the release", (t) => {
  const s = scratch(t);
  const files = (bullet: string) => ({
    ...baseFiles("1.2.3", LOG_START),
    "changes/kept.md": fragment("major", "- Kept."),
    "changes/edited.md": fragment("major", bullet),
  });
  const prev = s.commit({
    ...files("- Before."),
    "changes/deleted.md": fragment("major", "- Gone."),
  });
  const release = s.commit(files("- Before."), [prev], `Release v1.2.3 (cut ${prev})\n`);
  const added = { "changes/added.md": fragment("patch", "- Added.") };
  const cut = s.commit({ ...files("- Corrected after the release."), ...added }, [prev]);
  assert.deepEqual(released(planRelease(s.repo, cut, release)).fragments, ["changes/added.md"]);
});

void test("takes the highest bump of the pending fragments over the stable version", (t) => {
  const s = scratch(t);
  const { stable } = legacyStable(s);
  const cases: [string[], string][] = [
    [["patch", "patch"], "1.2.4"],
    [["patch", "minor"], "1.3.0"],
    [["minor", "major", "patch"], "2.0.0"],
  ];
  for (const [bumps, version] of cases) {
    const fragments = Object.fromEntries(
      bumps.map((bump, i) => [`changes/f${i}.md`, fragment(bump, `- F${i}.`)]),
    );
    const files = {
      ...baseFiles("0.9.0", LOG_START),
      [SKILL]: `${skillHead("0.9.0")}Body of the cut.\n`,
    };
    const plan = released(
      planRelease(s.repo, s.commit({ ...files, ...fragments }, [stable]), stable),
    );
    assert.equal(plan.version, version, bumps.join(","));
    assert.equal(
      plan.bump,
      bumps.includes("major") ? "major" : bumps.includes("minor") ? "minor" : "patch",
    );
    assert.equal(plan.files[SKILL], `${skillHead(version)}Body of the cut.\n`);
  }
});

void test("reads the version of the files the stable tip has, and writes the new ones", (t) => {
  const s = scratch(t);
  const { stable } = legacyStable(s);
  const versions = JSON.parse(fixture("versions.txt")) as { files: object[] };
  versions.files.push({ file: "extra/manifest.json", pattern: '"version": "([^"]+)"' });
  const cut = s.commit(
    {
      ...baseFiles("0.9.0", LOG_START),
      [VERSIONS]: JSON.stringify(versions),
      "extra/manifest.json": '{"version": "0.9.0"}\n',
      "changes/x.md": fragment("patch", "- X."),
    },
    [stable],
  );
  assert.equal(
    released(planRelease(s.repo, cut, stable)).files["extra/manifest.json"],
    '{"version": "1.2.4"}\n',
  );
  const split = s.commit(
    { ...baseFiles("1.2.3", LOG_START), [PLUGIN]: pluginJson("1.2.2") },
    [stable],
    legacyRelease("1.2.3", cut),
  );
  assert.throws(() => planRelease(s.repo, cut, split), /version files disagree at/u);
});

void test("skips to the next patch number while a release or engine tag holds the version", (t) => {
  const s = scratch(t);
  const { stable } = legacyStable(s);
  const cut = (bump: string) =>
    s.commit({ ...baseFiles("1.2.3", LOG_START), "changes/x.md": fragment(bump, "- X.") }, [
      stable,
    ]);
  s.tag("v1.2.4", stable);
  s.tag("engine-v1.2.5", stable);
  s.tag("engine-v1.3.0", stable);
  assert.equal(released(planRelease(s.repo, cut("patch"), stable)).version, "1.2.6");
  assert.equal(released(planRelease(s.repo, cut("minor"), stable)).version, "1.3.1");
});

void test("finds the previous cut in legacy and new release subjects and refuses others", (t) => {
  const s = scratch(t);
  const prev = s.commit({
    ...baseFiles("1.2.3", LOG_START),
    "changes/old.md": fragment("patch", "- Old."),
  });
  const cut = s.commit(
    { ...baseFiles("1.2.3", LOG_START), "changes/new.md": fragment("patch", "- New.") },
    [prev],
  );
  const other = s.commit(baseFiles("1.2.3", LOG_START), [prev], "unrelated\n");
  const stable = (message: string) => s.commit(baseFiles("1.2.3", LOG_START), [prev], message);
  for (const message of [
    `Release v1.2.3 (cut ${prev})\n`,
    `Release v1.2.3 (cut ${prev}) (#12)\n`,
    `Release v1.2.3\n\nRelease-Cut: ${prev}\n`,
    legacyRelease("1.2.3", prev),
  ])
    assert.deepEqual(released(planRelease(s.repo, cut, stable(message))).fragments, [
      "changes/new.md",
    ]);
  const refusals: [string, RegExp][] = [
    ["Release v1.2.3\n", /is not a release commit/u],
    [
      `Release v1.2.3 (cut ${prev})\n\nRelease-Cut: ${other}\n`,
      /release title and Release-Cut trailer disagree/u,
    ],
    [
      `Release v1.2.3\n\nRelease-Cut: ${prev.slice(0, 12)}\n`,
      /Release-Cut must contain exactly one full commit SHA/u,
    ],
  ];
  for (const [message, error] of refusals)
    assert.throws(() => planRelease(s.repo, cut, stable(message)), error);
  const elsewhere = s.commit(baseFiles("1.2.3", LOG_START), [], "root\n");
  assert.throws(
    () => planRelease(s.repo, elsewhere, stable(`Release v1.2.3 (cut ${prev})\n`)),
    /does not contain/u,
  );
});
