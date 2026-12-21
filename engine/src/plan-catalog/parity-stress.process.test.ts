import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { decode, parseTable } from "./boundary.ts";
import { emptyItem, nextClock, PlanCatalog } from "./entry.ts";
import type { PlanState } from "./entry.ts";
import { digest, importTable } from "./projection.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const entry = new URL("./entry.ts", import.meta.url).href;
const lock = new URL("./lock.ts", import.meta.url).href;
const start = "<!-- orch:items:start -->";
const end = "<!-- orch:items:end -->";
const paused = '<!-- orch:paused {"item hold": "esperar ✋"} -->';
const closed = "<!-- orch:closed 2025-10-09T10:00:00Z -->";
const name = "p.md";

function plan(eol = "\n"): string {
  return [
    "# Plan 計画 🧭",
    "",
    "Repo: demo/app",
    "",
    "## Current state",
    paused,
    closed,
    "",
    "| ID | Item | State | PR / issue | Needs owner | Runbook |",
    "| --- | --- | --- | --- | --- | :--- |",
    "| a | Ünïcödé 日本語 🧪 \\| pipe | pending | demo/app#1, other/repo#2 | no |  link \\| label |",
    "| b | مرحبا بالعالم | queued | org/other#7 | no |   |",
    "| c | Emoji 🚀 | pending |  | no |  |",
    "",
    "## History",
    "Prose 履歴 ✍️",
    "",
  ].join(eol);
}

function fixture(t: TestContext, text = plan()) {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-parity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "home"));
  const file = join(root, name);
  writeFileSync(file, text);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    AGENT_ORCHESTRATION_ASSETS: join(root, "assets.yaml"),
    TMPDIR: tmpdir(),
  };
  const database = join(root, "p.catalog.sqlite");
  const released = new WeakSet<PlanCatalog>();
  const close = (catalog: PlanCatalog) => {
    released.add(catalog);
    catalog.close();
  };
  const open = () => {
    const catalog = new PlanCatalog(root, database);
    t.after(() => released.has(catalog) || catalog.close());
    return catalog;
  };
  const sync = (...flags: string[]) => {
    const result = spawnSync(process.execPath, [cli, "plan", "sync", "--file", file, ...flags], {
      env,
      encoding: "utf8",
    });
    return { status: result.status, out: result.stdout, err: result.stderr };
  };
  return { root, file, database, env, open, close, sync, read: () => readFileSync(file, "utf8") };
}

const item = (note: string, tsMs: number) => ({
  ...emptyItem(),
  fields: { note: { value: note, clock: nextClock("late", tsMs) } },
});

const outside = (text: string) =>
  text.slice(0, text.indexOf(start)) + text.slice(text.indexOf(end) + end.length);

// Compare what the Markdown table holds with what the catalog holds, ignoring clocks and blanks.
function view(state: PlanState) {
  const nonEmpty = (entries: [string, string][]) =>
    Object.fromEntries(entries.filter(([, value]) => value.trim() !== ""));
  return Object.fromEntries(
    Object.entries(state).map(([id, { fields, customColumns }]) => [
      id,
      nonEmpty([
        ...Object.entries(fields).map(([key, { value }]) => [key, value] as [string, string]),
        ...Object.entries(customColumns).map(
          ([key, { value }]) => [`c:${key}`, value.trim()] as [string, string],
        ),
      ]),
    ]),
  );
}

function assertParity(text: string, catalog: PlanCatalog) {
  const table = parseTable(Buffer.from(text));
  assert.ok(table, "the Items table parses");
  assert.equal(text.split(start).length - 1, 1, "one start marker");
  assert.equal(text.split(end).length - 1, 1, "one end marker");
  const state = catalog.state(name);
  assert.ok(state);
  assert.deepEqual(view(state), view(importTable(table, nextClock("check", 0))));
}

function widen(text: string, header: string, values: string[]): string {
  const lines = text.split("\n");
  let row = -2;
  for (let i = lines.indexOf(start) + 1; lines[i] !== end; i += 1) {
    const cell = row === -2 ? ` ${header} ` : row === -1 ? " --- " : ` ${values[row]} `;
    lines[i] += `${cell}|`;
    row += 1;
  }
  return lines.join("\n");
}

for (const eol of ["\n", "\r\n"]) {
  const label = eol === "\n" ? "LF" : "CRLF";
  void test(`${label} round trip keeps Unicode, pipes, refs, blanks and the markers outside the table`, (t) => {
    const { file, open, sync, read } = fixture(t, plan(eol));
    const catalog = open();
    assert.equal(sync().status, 0);
    const first = read();
    assert.ok(first.includes(paused) && first.includes(closed));
    assert.ok(
      first.includes("| Ünïcödé 日本語 🧪 \\| pipe |"),
      "the original cells stay byte for byte",
    );
    assert.ok(first.includes("|   |"), "a whitespace-only custom cell stays");
    const update = {
      b: item("ノート 🎯 | pipe", 5),
      c: {
        ...emptyItem(),
        fields: { prIssue: { value: "o/r#1, o/r#2", clock: nextClock("late", 5) } },
      },
    };
    assert.equal(catalog.update(name, update).status, "synced");
    const second = read();
    assert.equal(
      outside(second),
      outside(first),
      "prose and markers outside the table are untouched",
    );
    assert.ok(second.includes("ノート 🎯 \\| pipe"), "the pipe is escaped on render");
    assert.ok(second.includes("o/r#1, o/r#2"));
    assert.equal(
      second.replaceAll("\r\n", "").includes("\n"),
      eol === "\n",
      "no mixed line endings",
    );
    assert.equal(second.includes("\r"), eol === "\r\n");
    const table = parseTable(Buffer.from(second));
    const noteIndex = table?.columns.findIndex(({ key }) => key === "note") ?? -1;
    assert.equal(decode(table?.rows.get("b")?.[noteIndex] ?? ""), "ノート 🎯 | pipe");
    assert.equal(
      decode(table?.rows.get("a")?.[noteIndex] ?? "x"),
      "",
      "a new column is blank for other rows",
    );
    assertParity(second, catalog);
    const settled = readFileSync(file);
    assert.equal(sync().status, 0);
    assert.deepEqual(readFileSync(file), settled, "a second sync changes nothing");
  });
}

void test("a committed empty optional column keeps clock 0 so an earlier delta still wins", (t) => {
  const { file, open, sync, read } = fixture(t);
  const catalog = open();
  assert.equal(sync().status, 0);
  const text = widen(read(), "Note", ["", "手書き ✍️", ""]);
  assert.equal(catalog.commit(name, digest(readFileSync(file)), text).status, "synced");
  const state = catalog.state(name);
  assert.equal(state?.a?.fields.note?.clock.tsMs, 0, "the blank cell carries the import clock");
  assert.ok((state.b?.fields.note?.clock.tsMs ?? 0) > 0, "a written cell carries a commit clock");
  assert.equal(catalog.update(name, { a: item("tarde", 5) }).status, "synced");
  assert.equal(catalog.state(name)?.a?.fields.note?.value, "tarde");
  assertParity(read(), catalog);
});

void test("a hand edit inside the markers is reported, kept and adopted, never clobbered", (t) => {
  const { file, open, sync, read } = fixture(t);
  const catalog = open();
  assert.equal(sync().status, 0);
  const edited = read().replace("| queued |", "| blocked |");
  writeFileSync(file, edited);
  const refused = sync();
  assert.equal(refused.status, 2);
  assert.ok(refused.err.includes("diverged"), refused.err);
  const status = catalog.update(name, { c: item("later", 5) });
  assert.ok(status.status === "deferred" && status.reason.includes("diverged"));
  assert.equal(read(), edited);
  assert.equal(catalog.state(name)?.b?.fields.state?.value, "queued", "the catalog is untouched");
  const adopted = catalog.commit(name, digest(readFileSync(file)), edited);
  assert.deepEqual({ ...adopted, digest: "" }, { status: "synced", digest: "", adopted: true });
  assert.equal(catalog.state(name)?.b?.fields.state?.value, "blocked");
  assert.equal(sync().status, 0);
  assert.equal(read(), edited);
  assertParity(edited, catalog);
});

void test("rollback refuses a diverged table and a pending projection without editing", (t) => {
  const { file, database, root, open, sync, read } = fixture(t);
  assert.ok(sync("--rollback").err.includes("No structured state"));
  assert.equal(sync().status, 0);
  const synced = read();
  writeFileSync(file, synced.replace("| queued |", "| blocked |"));
  const diverged = sync("--rollback");
  assert.equal(diverged.status, 2);
  assert.ok(diverged.err.includes("Synchronize the plan"), diverged.err);
  assert.equal(read(), synced.replace("| queued |", "| blocked |"), "no edit on refusal");
  writeFileSync(file, synced);
  rmSync(database);
  rmSync(`${database}-wal`, { force: true });
  rmSync(`${database}-shm`, { force: true });
  const crashed = new PlanCatalog(root, database, {
    afterReplace() {
      throw new Error("simulated crash");
    },
  });
  assert.equal(crashed.sync(name).status, "synced");
  assert.equal(crashed.update(name, { c: item("pendiente", 5) }).status, "deferred");
  crashed.close();
  const projected = read();
  assert.ok(projected.includes("pendiente"), "the replace landed before the crash");
  const pending = sync("--rollback");
  assert.equal(pending.status, 2);
  assert.ok(pending.err.includes("Synchronize the plan"), pending.err);
  assert.equal(read(), projected, "no edit on refusal");
  assert.equal(sync().status, 0, "plain sync settles the pending projection");
  assert.equal(sync("--rollback").status, 0);
  assertParity(read(), open());
});

void test("rollback and resume keep every edit, and a diverged resume recovers from the Markdown", (t) => {
  const { file, database, open, close, sync, read } = fixture(t);
  const catalog = open();
  assert.equal(sync().status, 0);
  assert.equal(sync("--rollback").out, "sync: Markdown rollback is active\n");
  const frozen = read();
  const blocked = sync();
  assert.equal(blocked.status, 2);
  assert.ok(blocked.err.includes("rollback is active"), blocked.err);
  const status = catalog.update(name, { c: item("no", 5) });
  assert.ok(status.status === "deferred" && status.reason.includes("rollback is active"));
  assert.equal(read(), frozen);
  assert.equal(sync("--resume-structured").status, 0);
  assert.equal(read(), frozen, "resuming without edits changes nothing");
  assert.equal(catalog.update(name, { c: item("tras reanudar", 5) }).status, "synced");
  assert.equal(sync("--rollback").status, 0);
  const edited = read()
    .replace("| queued |", "| blocked |")
    .replace("Prose 履歴 ✍️", "Prose 履歴 ✍️\nEdit made in Markdown mode");
  writeFileSync(file, edited);
  const refused = sync("--resume-structured");
  assert.equal(refused.status, 2);
  assert.ok(refused.err.includes("changed during rollback"), refused.err);
  assert.equal(read(), edited, "the Markdown edits survive the refusal");
  close(catalog);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(database + suffix, { force: true });
  assert.equal(sync().status, 0, "plain sync re-imports the Markdown as the source of truth");
  assert.equal(read(), edited);
  assertParity(edited, open());
});

const worker = `
  import { readFileSync, renameSync, writeFileSync } from "node:fs";
  import { basename, dirname } from "node:path";
  import { emptyItem, nextClock, PlanCatalog } from ${JSON.stringify(entry)};
  import { withPlanLock } from ${JSON.stringify(lock)};
  const [role, file, id, rounds] = process.argv.slice(1);
  const catalog = new PlanCatalog(dirname(file), file.slice(0, -3) + ".catalog.sqlite");
  let clock;
  let failed = 0;
  for (let i = 1; i <= Number(rounds); i += 1) {
    if (role === "prose") {
      withPlanLock(file, () => {
        const text = readFileSync(file, "utf8");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8); // an editor that thinks
        writeFileSync(file + ".tmp-" + id, text + id + " prose " + i + " ✍️\\n");
        renameSync(file + ".tmp-" + id, file);
      });
    } else if (role === "items") {
      clock = nextClock(id, Date.now(), ...(clock ? [clock] : []));
      const fields = { note: { value: id + " v" + i + " 日本語", clock } };
      const customColumns = { ["Via " + id]: { value: " ✓ " + id + " v" + i + " ", clock } };
      const status = catalog.update(basename(file), { [id]: { ...emptyItem(), fields, customColumns } });
      if (status.status !== "synced") { failed += 1; console.error(status.reason); }
    } else if (catalog.sync(basename(file)).status !== "synced") failed += 1;
  }
  catalog.close();
  process.exitCode = failed === 0 ? 0 : 1;`;

void test("concurrent prose editors, item writers and reconcilers lose nothing", async (t) => {
  const { file, env, open, sync, read } = fixture(t);
  assert.equal(sync().status, 0);
  const rounds = 8;
  const rows = ["a", "b", "c"];
  const prose = ["w1", "w2", "w3"];
  const jobs = [
    ...prose.map((id) => ["prose", id]),
    ...rows.map((id) => ["items", id]),
    ...["r1", "r2"].map((id) => ["sync", id]),
  ].map(([role = "", id = ""]) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        worker,
        role,
        file,
        role === "sync" ? name : id,
        `${rounds}`,
      ],
      { env, stdio: ["ignore", "ignore", "pipe"] },
    );
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    return new Promise<string>((resolve) => {
      child.on("close", (status) =>
        resolve(status === 0 ? "" : `${role} ${id}: ${status} ${stderr}`),
      );
    });
  });
  assert.deepEqual((await Promise.all(jobs)).filter(Boolean), []);
  const text = read();
  for (const id of prose)
    for (let i = 1; i <= rounds; i += 1)
      assert.equal(
        text.split(`\n${id} prose ${i} ✍️\n`).length,
        2,
        `${id} prose ${i} appears once`,
      );
  for (const id of rows) {
    assert.ok(text.includes(`${id} v${rounds} 日本語`), `${id} kept its last item update`);
    assert.ok(text.includes(`✓ ${id} v${rounds} `), `${id} kept its custom column update`);
  }
  assert.ok(text.includes(paused) && text.includes(closed) && text.includes("Prose 履歴 ✍️"));
  assertParity(text, open());
  assert.equal(sync().status, 0, "the plan syncs cleanly after the race");
  assert.equal(read(), text, "and the table needs no further projection");
});
