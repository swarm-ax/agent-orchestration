// `fresh_reviewer` in orch_selection_receipts.py (#617): the reviewer select that a receipt or
// binding of another role asks for. The receipt has passed `lookup`'s validation.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { optStr, orchCommand, type LandArgs } from "../landing/command.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { Defer } from "./report-text.ts";
import { parsePme } from "./review-identity.ts";
import type { Lookup } from "./selection-receipt.ts";

/** A string the receipt holds; an orchestrator's complexity and risk may be None. */
function held(receipt: Lookup["receipt"], key: string, fallback: string): string {
  const value = receipt.get(key);
  return typeof value === "string" ? value : fallback;
}

/** `--implementer`: the argument, else an implementer receipt's bound or selected model. */
function author(a: LandArgs, { receipt, bound }: Lookup): string {
  const given = optStr(a, "implementer") ?? "";
  if (given !== "" || receipt.get("role") !== "implementer") return given;
  const model = bound?.get("model");
  if (model === undefined || !pyTruthy(model))
    return parsePme(held(receipt, "rung", ""))?.[1] ?? "";
  if (typeof model !== "string") throw new Defer("a model ID that is not text");
  return model;
}

export function freshReviewer(a: LandArgs, found: Lookup): string {
  const { receipt } = found;
  const offers = optStr(a, "available") ?? "";
  const args = ["--role", "reviewer", "--run-id", "auto", "--repo", held(receipt, "repo", "")];
  for (const name of ["ref", "base", "head"]) {
    const value = optStr(a, name);
    if (value !== undefined) args.push(`--${name}`, value);
  }
  args.push("--complexity", held(receipt, "complexity", "hard"));
  args.push("--risk", held(receipt, "risk", "high"));
  args.push("--available", offers === "" ? "@available-models.txt" : offers);
  const command = orchCommand(a, "select", args, ["repo_dir", "assets", "catalog", "ledger"]);
  const setup = offers === "" ? "save current provider:model offers in available-models.txt; " : "";
  const named = author(a, found);
  return `${setup}run ${command} --implementer ${named === "" ? '"$IMPLEMENTER"' : shellQuote(named)}`;
}
