"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { shouldRefreshAfterVisibility } from "./auto-refresh-on-return-policy";

type AutoRefreshOnReturnOptions = {
    refreshOnFocus?: boolean;
    refreshOnVisibility?: boolean;
    refreshOnMount?: boolean;
    minimumHiddenMs?: number;
    restoredPageShowOnly?: boolean;
    suspend?: boolean;
};

export function useAutoRefreshOnReturn({
    refreshOnFocus = true,
    refreshOnVisibility = true,
    refreshOnMount = true,
    minimumHiddenMs = 0,
    restoredPageShowOnly = false,
    suspend = false,
}: AutoRefreshOnReturnOptions = {}) {
    const router = useRouter();
    const hiddenAt = useRef<number | null>(null);
    const lastRefreshAt = useRef(0);
    const pendingRefresh = useRef(false);
    const suspended = useRef(suspend);
    suspended.current = suspend;

    useEffect(() => {
        if (!suspend && pendingRefresh.current) {
            pendingRefresh.current = false;
            router.refresh();
        }
    }, [router, suspend]);

    useEffect(() => {
        const refresh = () => {
            if (suspended.current) {
                pendingRefresh.current = true;
                return;
            }
            // Visibility and page restoration can report the same return together.
            if (Date.now() - lastRefreshAt.current < 1000) return;
            lastRefreshAt.current = Date.now();
            router.refresh();
        };

        if (refreshOnMount) refresh();

        const handleFocus = () => {
            if (refreshOnFocus) refresh();
        };
        const handleVisibility = () => {
            if (document.visibilityState === "hidden") {
                hiddenAt.current = Date.now();
            } else if (document.visibilityState === "visible") {
                const shouldRefresh = shouldRefreshAfterVisibility(hiddenAt.current, Date.now(), minimumHiddenMs);
                hiddenAt.current = null;
                if (refreshOnVisibility && shouldRefresh) refresh();
            }
        };
        const handlePageShow = (event: PageTransitionEvent) => {
            if (!restoredPageShowOnly || event.persisted) refresh();
        };
        const handlePopState = () => refresh();

        window.addEventListener("focus", handleFocus);
        window.addEventListener("pageshow", handlePageShow);
        window.addEventListener("popstate", handlePopState);
        document.addEventListener("visibilitychange", handleVisibility);

        return () => {
            window.removeEventListener("focus", handleFocus);
            window.removeEventListener("pageshow", handlePageShow);
            window.removeEventListener("popstate", handlePopState);
            document.removeEventListener("visibilitychange", handleVisibility);
        };
    }, [refreshOnFocus, refreshOnVisibility, refreshOnMount, minimumHiddenMs, restoredPageShowOnly, router]);
}
