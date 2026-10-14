import { useAppBridge } from "@shopify/app-bridge-react";

/**
 * Safe wrapper around useAppBridge().
 *
 * Hooks must be called unconditionally (Rules of Hooks). The previous version
 * called useAppBridge() inside an early-return branch and a try/catch, which
 * breaks React's hook ordering whenever the early return is taken (e.g. SSR or
 * a non-embedded render) and can crash the tree.
 *
 * Instead: always call the hook first, then decide what to return based on
 * environment checks. Callers already handle a null result.
 */
export function useSafeAppBridge(): ReturnType<typeof useAppBridge> | null {
    // Always called — satisfies the Rules of Hooks.
    const app = useAppBridge();

    if (typeof window === "undefined") return null;
    if (!(window as { shopify?: unknown }).shopify) return null;

    return app ?? null;
}