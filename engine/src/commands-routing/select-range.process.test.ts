import { compare, type Case } from "./select-sandbox.process.test.ts";

const call = (name: string, ...args: string[]): Case => ({ name, args, assets: null });
const offers = ["--available", "pool:model"];

await compare(
  [
    call("review range without offers", "--final-review", "--base", "old", "--head", "new"),
    call("shortest unique prefixes", "--hea=-tip", "--fi", "--ba=start", "--final"),
    call("last range values win", "--base=a=b", "--head", "tip", ...offers, "--hea=", "--ba", ""),
    call("missing head after repeat", "--head=first", "--hea"),
    call("missing base before switch", "--bas", "--final-review"),
    call("explicit switch value", "--fi=yes", "--head"),
    call("empty switch value", "--final-review="),
    call("choice error comes first", "--risk", "z", "--final-review=x"),
    call("choice error after range", "--base=old", "--risk=z"),
    call("ambiguous base", "--b"),
    call("ambiguous head with value", "--he=tip"),
    call("ambiguous help", "--h"),
    call("ambiguous final", "--f"),
  ],
  [
    ...[
      call("target before ranking", "--base", "old", "--head", "new", "--final-review", ...offers),
      call("switch alone with offers", ...offers, "--fi"),
      call("last head nonempty", "--head=", ...offers, "--hea=tip"),
      call("base alone", ...offers, "--ba=old"),
    ].map((spec) => ({
      ...spec,
      reason: "select review target needs Python",
      python: "fill --complexity",
    })),
    {
      ...call("longer spelling", "--final-reviews"),
      reason: "flag needs argparse",
      python: "unrecognized arguments",
    },
    { ...call("single dash", "-head"), reason: "flag needs argparse", python: "example:" },
    {
      ...call("unmodelled switch repr", "--fi=a'b"),
      reason: "flag needs argparse",
      python: "ignored explicit argument",
    },
    {
      ...call("separator", "--", "--head"),
      reason: "flag needs argparse",
      python: "unrecognized arguments",
    },
  ],
);
