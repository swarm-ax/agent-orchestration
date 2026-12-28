// Ledger URLs on authorities with a port (#617 C1-B4 v3).
import { neverForeign } from "./review-only-fixture.test.ts";

neverForeign(["github.com:0", "github.com:443", "github.com:8443", "github.com:"]);
