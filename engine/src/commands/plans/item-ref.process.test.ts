import { type Case, NOW, plan, row, runCases } from "./item-harness.process.test.ts";

// Differential parity for `item <plan> <id> --ref URL` (see item-harness.process.test.ts): argparse
// passes the value through `strip_ref_list_credentials` and, when that changes it, prints
// `advisory: removed URL credentials or forge query/fragment from --ref` on stderr before anything
// else runs, so the advisory also precedes a refusal.
const ASSETS = { "assets.yaml": "providers: []\n" };
const ref = (name: string, value: string, args: string[] = [], more: Partial<Case> = {}): Case => ({
  name: `item --ref ${name}`,
  args: ["p.md", "a", "--ref", value, ...args, ...NOW],
  home: ASSETS,
  files: { "p.md": plan([row("a", "First")]) },
  ...more,
});
const DONE = ["--state", "done"];

await runCases([
  ref("with a plain URL", "https://example.com/pr/1", DONE),
  ref("with a forge pull request URL", "https://github.com/o/r/pull/5", ["--state", "pending"]),
  ref("without a state change", "https://example.com/pr/1"),
  ref("with URL credentials", "https://user:secret@example.com/x", DONE),
  ref("with a forge fragment", "https://github.com/o/r/pull/5#issuecomment-9", DONE),
  ref("with a forge query", "https://gitlab.com/o/r/-/merge_requests/7?tab=files", DONE),
  ref("with a credential query field", "https://example.com/a?access_token=t&x=1#f", DONE),
  ref("with a forge token outside a route", "https://github.com/o/r/blob/x?token=t;a=b", DONE),
  // Python matches a query key by `unquote_plus(key).casefold()`: `ß` and `ẞ` fold to `ss`, `ſ` to `s`.
  ...[
    "acce%C3%9F_token",
    "ACCE%E1%BA%9E_TOKEN",
    "acces%C5%BF_token",
    "acce%C5%BF%C5%BF_token",
    "x-amz-%C5%BFignature",
    "acce\u00df_token",
  ].map((key) =>
    ref(`with the credential field ${key}`, `https://example.com/a?${key}=secret&ok=1`, DONE, {
      env: { LANG: "C.UTF-8" },
    }),
  ),
  ref("on another scheme", "ftp://u:p@example.com/x", DONE),
  ref("in a list with labels", "PR https://u:p@example.com/a, see https://example.com/b.", DONE),
  ref("in parentheses", "[x](https://u:p@example.com/b(c)) (https://example.com/d?access_token=t)"),
  ref("past a word", "notes:https://u:p@example.com/a;b", DONE),
  // Inside parentheses a URL runs to the closing one, past a comma.
  ref("in parentheses past a comma", "(https://example.com/a?x=1,y&access_token=t)", DONE),
  // Trailing dots and the closing parentheses a URL does not open stay outside it.
  ref("before a full stop", "see https://example.com/a?access_token=t.", DONE),
  ref("with parentheses in its query", "https://example.com/a?access_token=(t))", DONE),
  ref("with brackets in its path", "https://u:p@example.com/a[1]", DONE),
  ref("without a scheme", "example.com/a ://u:p@b", DONE),
  {
    ...ref("given with an equals sign", "", DONE),
    args: ["p.md", "a", "--ref=https://u:p@example.com/x", ...DONE, ...NOW],
  },
  ref("in a --json page", "https://u:p@example.com/x", [...DONE, "--json"]),
  ref("before a refusal", "https://u:p@example.com/x", ["--state", "nope"]),
  ref("before an extra word", "https://u:p@example.com/x", ["extra"]),
  {
    ...ref("on a new item", "", DONE),
    args: ["p.md", "Second", "--new", "--ref", "https://u:p@example.com/x", ...DONE, ...NOW],
  },
  // The blocked advisory names the plan's repo, so the plan gives one.
  ref("on a blocked row", "https://github.com/o/r/pull/5#x", ["--state", "blocked"], {
    files: { "p.md": plan([row("a", "First")], ["Owner thread: t-1", "Repo: o/r"]) },
  }),
  // urlsplit checks a bracketed or non-ASCII host; the port does not model those checks.
  ref("with an unclosed IPv6 host defers", "https://[::1/x", DONE, {
    defers: true,
    reason: "--ref URL needs argparse",
  }),
  ref("with a non-ASCII host defers", "https://u:p@ex\u00e4mple.com/x", DONE, {
    defers: true,
    reason: "--ref URL needs argparse",
    env: { LANG: "C.UTF-8" },
  }),
]);
