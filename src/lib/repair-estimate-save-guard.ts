export function sameEstimateItemIds(left: readonly number[], right: readonly number[]): boolean {
    if (left.length !== right.length) return false;
    const sortedRight = [...right].sort((a, b) => a - b);
    return [...left].sort((a, b) => a - b).every((id, index) => id === sortedRight[index]);
}

export function matchesExpectedEstimateItemIds(expected: unknown, actual: readonly number[]): boolean {
    return Array.isArray(expected) && expected.every((id) => Number.isSafeInteger(id)) &&
        sameEstimateItemIds(expected, actual);
}

export function estimateHydrationAction(input: {
    awaitingIds: readonly number[] | null;
    incomingIds: readonly number[];
    baselineIds: readonly number[];
    pendingSave: boolean;
    draftDirty: boolean;
}): "wait" | "hydrate" | "conflict" | "none" {
    if (input.awaitingIds && !sameEstimateItemIds(input.incomingIds, input.awaitingIds)) return "wait";
    if (input.pendingSave || !sameEstimateItemIds(input.incomingIds, input.baselineIds)) {
        return input.draftDirty ? "conflict" : "hydrate";
    }
    return "none";
}
