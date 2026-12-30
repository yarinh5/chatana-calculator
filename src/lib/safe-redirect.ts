export function safeInviteRedirect(value: string | null | undefined): string | null {
  const path = value?.trim();
  return path && /^\/workspace\/join\/[a-zA-Z0-9_-]+$/.test(path) ? path : null;
}

// Router state may carry a destination page only. Never copy a previous
// workspace, search parameters, a fragment or an invitation into history state.
const protectedPages = new Set([
  "/dashboard",
  "/guests",
  "/workspace",
  "/rsvp",
  "/vendors",
  "/seating",
  "/tasks",
  "/documents",
  "/transport",
  "/notifications",
  "/market-prices",
  "/scenarios",
  "/admin/market-prices",
  "/admin",
]);

export function safeReturnPage(value: unknown): string | null {
  return typeof value === "string" && protectedPages.has(value) ? value : null;
}

export function authFallbackPath(isAdmin?: boolean) {
  return isAdmin ? "/admin" : "/dashboard";
}

export function redirectParam(path: string | null) {
  return path ? `?redirect=${encodeURIComponent(path)}` : "";
}
