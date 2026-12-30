import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authFallbackPath,
  redirectParam,
  safeInviteRedirect,
  safeReturnPage,
} from "./safe-redirect.ts";

test("only an exact protected page may accompany a local sign-in", () => {
  for (const path of [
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
  ]) {
    assert.equal(safeReturnPage(path), path);
    assert.equal(safeInviteRedirect(path), null);
    assert.equal(safeReturnPage(path + "?event=private"), null);
    assert.equal(safeReturnPage(path + "#section"), null);
  }
  for (const invalid of [
    undefined,
    null,
    true,
    ["/guests"],
    { pathname: "/rsvp" },
    "/workspace/join/example",
    "/rsvp/token",
    "/login",
    "/register",
    "/reset-password",
    "https://outside.invalid/guests",
    "//outside.invalid",
    "/tasks/../guests",
    "/%67uests",
  ])
    assert.equal(safeReturnPage(invalid), null);
  assert.equal(authFallbackPath(false), "/dashboard");
  assert.equal(authFallbackPath(true), "/admin");
});

test("invitation redirects accept a single URL-safe token and no extra data", () => {
  const base = "/workspace/join/";
  const invite = base + "QA-example_1";
  const parsed = new URLSearchParams(redirectParam(invite));
  assert.equal(safeInviteRedirect(parsed.get("redirect")), invite);
  for (const value of [
    undefined,
    null,
    "",
    base,
    base + "..",
    base + "a/b",
    base + "a\\b",
    base + "a%2Fb",
    invite + "?redirect=/dashboard",
    invite + "#session",
    "//outside.invalid" + invite,
    "https://outside.invalid" + invite,
  ]) {
    assert.equal(redirectParam(safeInviteRedirect(value)), "");
  }
});
