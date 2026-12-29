// Required checks whose names are not ASCII, for the one-call differentials (once-harness and
// once.process.test.ts). The port reads every name below from the engine's Unicode tables, as each
// Python from 3.10 on does, except RARE_NAME: its emoji (U+1FAE8, added in Unicode 15.0) is
// unassigned, so unprintable, for Python 3.10 and 3.11 and printable from 3.12 on.
const pending = (name: string): unknown => [{ name, status: "pending", required: true }];

/** Latin, Cyrillic, Greek, CJK, Arabic, Devanagari and emoji names, mixed with ASCII; a zero-width
 * joiner, an ideographic space, a soft hyphen or a line separator makes the last four unprintable. */
export const STABLE_NAMES = [
  "Compilación",
  "Сборка",
  "Δοκιμή",
  "构建",
  "اختبار",
  "परीक्षण",
  "🚀 deploy",
  "ci-Сборка-✅",
  "\u{1f469}\u200d\u{1f4bb} review",
  "lint\u3000",
  "build\u00ad",
  "Сборка\u2028",
];
/** A real check name whose printability Python's Unicode version decides. */
export const RARE_NAME = "\u{1fae8} flaky e2e";

/** A live read's required checks: the names above, a status the port reads as Python does, and a
 * passing and an optional check. */
export const UNICODE_CHECKS: readonly unknown[] = [
  ...STABLE_NAMES.map(pending),
  pending(RARE_NAME),
  [{ name: "ci", status: "PÉNDING", required: true }],
  [{ name: "构建", status: "success", required: true }],
  [{ name: "Compilación", status: "pending", required: false }],
];

/** A fresh retry's checks: as often the rare name, which defers after the reads, as names the port
 * reads. */
export const FRESH_CHECKS: readonly unknown[] = [
  pending(RARE_NAME),
  pending("Сборка"),
  pending(RARE_NAME),
  [{ name: "构建", status: "success", required: true }],
];
