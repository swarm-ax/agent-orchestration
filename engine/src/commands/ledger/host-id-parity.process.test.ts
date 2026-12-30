import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import {
  ledgerWriters,
  stamp,
  version,
  type Box,
} from "../../../tooling/process-fixtures/host-id-ledger-writers.fixture.ts";
import {
  compare,
  usageWriters,
  withHome,
} from "../../../tooling/process-fixtures/host-id-usage-writers.fixture.ts";
import { appendBulk } from "../ops/usage-store.ts";
import { logRetroStart } from "../retro/start.ts";
import { parsedLine } from "./gate-state.ts";
import { rowLine } from "./note.ts";
import { hostLine, prepareHostId, ROTATE_BYTES } from "./store.ts";

const writers = {
  ...ledgerWriters,
  ...usageWriters,
  retro: (box: Box): string => {
    const env = { cwd: box.home, assetsPath: box.assets, env: box.env, skillVersion: version };
    const argv = ["--event", "retro", "--repo", "demo", ...stamp];
    const opened = logRetroStart([...argv, "--phase", "start"], env);
    assert.equal(opened.status, "handled", JSON.stringify(opened));
    const claim = JSON.stringify(opened).split("--claim ")[1]?.slice(0, 32) ?? "";
    const closed = logRetroStart([...argv, "--claim", claim], env);
    assert.equal(closed.status, "handled", JSON.stringify(closed));
    return readFileSync(box.ledger, "utf8");
  },
  gate: (_box: unknown, host: string) =>
    parsedLine([["event", "gate"]], { host, version: "1.2.3", key: "k" }),
};

const cases = [
  ["spaces, quote, backslash and replacement token", ' a "b" \\ $& '],
  ["BMP and DEL", "caf\u00e9\x7f"],
  ["astral", "lab\u{1f600}"],
  ["long ID", "x".repeat(300)],
] as const;

for (const [writer, write] of Object.entries(writers)) {
  for (const [name, value] of cases) {
    for (const source of ["environment", "file"]) {
      void test(`${writer}: ${source} with ${name}`, () => {
        withHome(source === "environment" ? value : undefined, (box) => {
          if (source === "file") writeFileSync(box.hostPath, `\x85\x1c${value}\t \r\n`);
          const host = prepareHostId(box.env).ensure();
          compare(write(box, host), box);
        });
      });
    }
  }
}

void test("file decoding retains BOM and translates internal CRLF and bare CR", () => {
  withHome("", (box) => {
    writeFileSync(box.hostPath, "\ufeffalpha\r\nbeta\rgamma  \r\n");
    compare(rowLine({ host_id: prepareHostId(box.env).ensure() }), box);
  });
});

for (const writer of ["report", "tick"] as const) {
  void test(`${writer} escapes opaque host IDs without host preparation`, () => {
    const host = 'a"\\$&\x7f\u{1f600}';
    withHome(host, (box) => compare(writers[writer](box, host), box));
  });
}

void test("a prepared ledger line escapes the host ID supplied by a concurrent creator", () => {
  withHome(undefined, (box) => {
    const line = hostLine(box.env, (host) => rowLine({ host_id: host }));
    assert.equal(typeof line, "function");
    writeFileSync(box.hostPath, 'a"\\$&\u{1f600}\n');
    if (typeof line === "function") compare(line(), box);
  });
});

const row = (host: string): string => rowLine({ event: "usage", run_key: "k", host_id: host });

void test("bulk capture uses the escaped ID created between prepare and ensure", () => {
  withHome(undefined, (box) => {
    const winner = 'a"\\$&\u{1f600}';
    appendBulk(
      box.ledger,
      box.env,
      [
        {
          key: "k",
          line: (host) => {
            writeFileSync(box.hostPath, winner + "\r\n");
            return row(host);
          },
        },
      ],
      100,
    );
    compare(readFileSync(box.ledger, "utf8"), box);
  });
});

for (const race of [false, true]) {
  void test(`bulk capture counts escaped bytes against rotation (concurrent ID: ${race})`, () => {
    const id = "\u{1f600}".repeat(30);
    withHome(race ? undefined : id, (box) => {
      const raw = JSON.stringify({ event: "usage", run_key: "k", host_id: id }) + "\n";
      const existing =
        JSON.stringify({ x: "x".repeat(ROTATE_BYTES - Buffer.byteLength(raw) - 20) }) + "\n";
      writeFileSync(box.ledger, existing);
      assert.throws(
        () =>
          appendBulk(
            box.ledger,
            box.env,
            [
              {
                key: "k",
                line: (host) => {
                  if (race) writeFileSync(box.hostPath, id);
                  return row(host);
                },
              },
            ],
            100,
          ),
        { message: "the capture would rotate the ledger" },
      );
      assert.equal(readFileSync(box.ledger, "utf8"), existing);
    });
  });
}
