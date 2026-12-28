// Ledger URLs on authorities that are malformed or hide the host (#617 C1-B4 v3).
import { neverForeign } from "./review-only-fixture.test.ts";

neverForeign(["[::1]", "github%2Ecom", "gitlab.com\\@github.com", ""]);
