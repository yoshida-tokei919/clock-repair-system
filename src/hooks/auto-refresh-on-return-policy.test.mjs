import assert from "node:assert/strict";
import test from "node:test";
import { shouldRefreshAfterVisibility } from "./auto-refresh-on-return-policy.ts";

test("incidental focus and a short hidden period do not need a repair refresh", () => {
    assert.equal(shouldRefreshAfterVisibility(null, 60_000, 30_000), false);
    assert.equal(shouldRefreshAfterVisibility(1_000, 30_999, 30_000), false);
});

test("a meaningful return refreshes repair data", () => {
    assert.equal(shouldRefreshAfterVisibility(1_000, 31_000, 30_000), true);
    assert.equal(shouldRefreshAfterVisibility(1_000, 31_001, 30_000), true);
});
