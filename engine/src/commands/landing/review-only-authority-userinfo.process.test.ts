// Ledger URLs on authorities with a port or user info (#617 C1-B4 v3).
import { neverForeign } from "./review-only-fixture.test.ts";

neverForeign([
  "gitlab.com:443",
  "user@github.com",
  "user:secret@github.com",
  "github.com@gitlab.com",
]);
