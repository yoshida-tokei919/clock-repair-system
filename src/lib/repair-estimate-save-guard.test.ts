import assert from "node:assert/strict";
import test from "node:test";

import { estimateHydrationAction, matchesExpectedEstimateItemIds } from "./repair-estimate-save-guard";

test("no-op refresh leaves no pending state, then a later external item change hydrates", () => {
    const baseline = { awaitingIds: null, baselineIds: [7, 8], pendingSave: false, draftDirty: false };
    assert.equal(estimateHydrationAction({ ...baseline, incomingIds: [7, 8] }), "none");
    assert.equal(estimateHydrationAction({ ...baseline, incomingIds: [9, 10] }), "hydrate");
});

test("real save waits for returned IDs and hydrates only a pristine draft", () => {
    const pending = { awaitingIds: [11, 12], baselineIds: [11, 12], pendingSave: true };
    assert.equal(estimateHydrationAction({ ...pending, incomingIds: [7, 8], draftDirty: false }), "wait");
    assert.equal(estimateHydrationAction({ ...pending, incomingIds: [11, 12], draftDirty: false }), "hydrate");
    assert.equal(estimateHydrationAction({ ...pending, incomingIds: [11, 12], draftDirty: true }), "conflict");
});

test("external estimate change with a dirty draft remains a conflict", () => {
    assert.equal(estimateHydrationAction({ awaitingIds: null, baselineIds: [7], incomingIds: [9], pendingSave: false, draftDirty: true }), "conflict");
});

test("status-only saves and real edits detect stale items; explicit deletion is distinct", () => {
    assert.equal(matchesExpectedEstimateItemIds([8, 7], [7, 8]), true);
    assert.equal(matchesExpectedEstimateItemIds([7, 8], [9, 10]), false);
    assert.equal(matchesExpectedEstimateItemIds([], []), true);
    assert.equal(matchesExpectedEstimateItemIds([], [7]), false);
    assert.equal(matchesExpectedEstimateItemIds(undefined, [7]), false);
});
