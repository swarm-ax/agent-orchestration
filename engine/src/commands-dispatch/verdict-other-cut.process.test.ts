import { cleanRef } from "../projection/clean-ref.ts";
import {
  flags,
  identity,
  lines,
  receipt,
  runCases,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

// Slice rows whose stored label `clean_ref` cut at 64 characters. The repository name sets where the
// cut falls: with `o/<name>`, `#` follows `13 + name.length` characters of the cleaned label.
const slug = (item: string): string => `${item}-${"a".repeat(60)}`;

function cut(
  name: string,
  length: number,
  items: string[],
  { current = "12", event = "select-receipt", defers = false, label = "" } = {},
): Case {
  const path = `o/${"r".repeat(length)}`;
  const at = `github.com/${path}#${current}`;
  const fetch = { fetch: `github.com/${path}` };
  const pr = (item: string): Fields => ({
    ...identity,
    repo_path: path,
    item_id: item,
    proof: fetch,
  });
  const row = (item: string, index: number): Fields => ({
    event,
    ts: "2026-03-01T11:00:00+00:00",
    repo: "r",
    ref: label === "" ? cleanRef(`github.com/${path}#${item}`) : label,
    run_id: `other-${index}`,
    role: "reviewer",
    ref_identity: pr(item),
  });
  return {
    name,
    remote: `https://github.com/${path}.git`,
    args: flags({ "--ref": at }),
    ledger: lines(receipt({ ref: cleanRef(at), ref_identity: pr(current) }), ...items.map(row)),
    defers,
  };
}

const slashLabel = (size: number): string => `o/r#12-${"a".repeat(size - 7)}`;

const two = [slug("2170"), slug("2171")];

await runCases([
  // The cut slice is the pull request's own: ignored, as Python does.
  ...[40, 45, 46, 47].map((n) => cut(`cut slice of the pull request, name ${n}`, n, [slug("12")])),
  ...["dispatch-check", "select"].map((event) =>
    cut(`cut slice in a ${event} row`, 45, [slug("12")], { event }),
  ),
  cut("cut slice in a review-round row", 45, [slug("12")], { event: "review-round", defers: true }),
  cut("two slices with one cut label", 45, [`${slug("12")}x`, `${slug("12")}y`]),
  cut("written label of 63 characters", 45, ["12-aaaa"]),
  cut("label of 65 characters", 1, [slug("12")], { label: slashLabel(65), defers: true }),
  // Another item's row, cut at each place around its number.
  cut("another item cut after the hyphen", 45, [slug("2170")]),
  cut("another item cut before the hyphen", 46, [slug("2170")]),
  cut("another item cut inside its number", 47, [slug("2170")]),
  cut("another item cut just after the hash", 50, [slug("2170")]),
  cut("another item cut before the hash", 51, [slug("2170")]),
  cut("two items with one label cut inside their numbers", 47, two),
  cut("an item that starts with the pull request number", 45, [slug("121")]),
  cut("a visible number shorter than the pull request's", 45, [slug("12")], { current: "1" }),
  cut("a cut number beside a shorter pull request", 47, [slug("2170")], { current: "2" }),
  // The visible number is the pull request's: its ref is then 64 characters or more.
  cut("a label cut at the pull request's number", 48, [slug("2170")], {
    current: "21",
    defers: true,
  }),
]);
