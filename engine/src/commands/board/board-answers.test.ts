import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { answersOf } from "./board-answers.ts";
import { readBoardPlan } from "./board-plans.ts";

const WIDE_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Updated | Decisions | Asked at | Rejected decisions |\n|---|---|---|---|---|---|---|---|---|\n";
const planText = (rows: string[]): string =>
  `# Plan\n\n## Current state (rewrite in place)\n\n${WIDE_HEAD}${rows.join("\n")}\n`;

void test("answersOf includes --source when --mine is set", () => {
  const box = mkdtempSync(join(tmpdir(), "board-1a-answers-"));
  try {
    const decision = (text: string, question: string) =>
      JSON.stringify([{ at: "2026-03-02T00:00:00+00:00", text, question, source: "owner-2" }]);
    const pathA = join(box, "a.md");
    const pathB = join(box, "b.md");
    writeFileSync(
      pathA,
      planText([
        `| a1 | Item | pending | #5 | yes: ship? | | ${decision("yes", "ship?")} | 2026-03-01T00:00:00+00:00 | |`,
        `| a2 | Item | pending | #6 | yes: flag? | | ${decision("-n value", "flag?")} | 2026-03-01T00:00:00+00:00 | |`,
      ]),
    );
    writeFileSync(pathB, planText([`| b1 | Item | done | #7 | no | | | | |`]));
    const planA = readBoardPlan(pathA, "a");
    const planB = readBoardPlan(pathB, "b");
    const viewA = { plan: planA, path: pathA };
    const pending = (planA.rows ?? []).map((row) => ({ view: viewA, row }));
    const parsedMine = {
      flags: new Map<string, string | true>([["--mine", "owner-1"]]),
      positionals: [],
    };
    const outMine = answersOf(parsedMine, [planA, planB], [viewA], pending);
    const cmd1 = outMine.commands.get("a1 a") ?? "";
    const cmd2 = outMine.commands.get("a2 a") ?? "";
    assert.ok(cmd1.includes("yes --source owner-1 --reuse "), cmd1);
    assert.ok(cmd2.includes("--source owner-1 --reuse "), cmd2);
    assert.ok(cmd2.includes(" -- "), cmd2);
    const parsedNoMine = { flags: new Map<string, string | true>(), positionals: [] };
    const outNoMine = answersOf(parsedNoMine, [planA, planB], [viewA], pending);
    assert.ok(!(outNoMine.commands.get("a1 a") ?? "").includes("--source"));
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("answersOf deduplicates symlinked plans keeping the open plan", () => {
  const box = mkdtempSync(join(tmpdir(), "board-answers-link-"));
  try {
    const decision = JSON.stringify([
      { at: "2026-03-02T00:00:00+00:00", text: "yes", question: "ship?", source: "owner-2" },
    ]);
    const pathA = join(box, "a.md");
    const linkB = join(box, "b.md");
    writeFileSync(
      pathA,
      planText([
        `| a1 | Item | pending | #5 | yes: ship? | | ${decision} | 2026-03-01T00:00:00+00:00 | |`,
      ]),
    );
    symlinkSync(pathA, linkB);
    const planA = readBoardPlan(pathA, "a");
    const planB = { ...planA, slug: "b" };
    const viewA = { plan: planA, path: pathA };
    const pending = (planA.rows ?? []).map((row) => ({ view: viewA, row }));
    const parsed = { flags: new Map<string, string | true>(), positionals: [] };
    const out = answersOf(parsed, [planA, planB], [viewA], pending);
    const [first] = pending;
    assert.ok(first !== undefined);
    const asked = out.asked.get(first.row);
    assert.ok(asked !== undefined);
    assert.equal(asked.peers.length, 0);
    assert.equal(asked.reuse, "yes");
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("answersOf excludes self-peer when both linked plans are open", () => {
  const box = mkdtempSync(join(tmpdir(), "board-answers-both-open-"));
  try {
    const pathA = join(box, "a.md");
    const linkB = join(box, "b.md");
    writeFileSync(pathA, planText([`| a1 | Item | pending | #5 | yes: ship? | | | | |`]));
    symlinkSync(pathA, linkB);
    const planA = readBoardPlan(pathA, "a");
    const planB = { ...planA, slug: "b", rows: (planA.rows ?? []).map((row) => ({ ...row })) };
    const viewA = { plan: planA, path: pathA };
    const viewB = { plan: planB, path: linkB };
    const pending = [
      ...(planA.rows ?? []).map((row) => ({ view: viewA, row })),
      ...planB.rows.map((row) => ({ view: viewB, row })),
    ];
    const parsed = { flags: new Map<string, string | true>(), positionals: [] };
    const out = answersOf(parsed, [planA, planB], [viewA, viewB], pending);
    for (const item of pending) {
      const asked = out.asked.get(item.row);
      assert.ok(asked !== undefined);
      assert.equal(asked.peers.length, 0, item.view.plan.slug);
    }
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
