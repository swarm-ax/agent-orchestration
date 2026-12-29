import { runCases, tick } from "./harness.process.test.ts";

await runCases(
  [
    ["--bogus"],
    ["--snapshott=x", "--snapshott=y", "--bogus", "--another"],
    ["--asssets", "--reop", "--planz-dir", "--managd"],
    ["--full", "--minne", "owner", "extra"],
    ["a.json", "--unknown", "extra", "-x", "--frum=t3"],
    ["--unknown", "--from", "code", "listing.json"],
    ["--unknown", "--help"],
    ["--help=yes"],
    ["-h="],
    ["--unknown", "--snapshot"],
  ].map((args) => tick("syntax " + JSON.stringify(args), args)),
);
