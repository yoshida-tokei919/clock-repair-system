export function shouldRefreshAfterVisibility(
    hiddenAt: number | null,
    visibleAt: number,
    minimumHiddenMs: number,
): boolean {
    return hiddenAt !== null && visibleAt - hiddenAt >= minimumHiddenMs;
}
