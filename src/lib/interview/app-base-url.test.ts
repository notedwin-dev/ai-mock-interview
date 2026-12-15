import { describe, expect, it } from "vitest";
import { getAppBaseUrl } from "./app-base-url";

describe("getAppBaseUrl", () => {
  it("returns the configured origin so the worker knows which app dispatched", () => {
    expect(getAppBaseUrl({ APP_PUBLIC_URL: "https://aimis.notedwin.dev" })).toBe(
      "https://aimis.notedwin.dev",
    );
    expect(getAppBaseUrl({ APP_PUBLIC_URL: "https://aimis.staging.notedwin.dev/" })).toBe(
      "https://aimis.staging.notedwin.dev",
    );
    expect(getAppBaseUrl({ APP_PUBLIC_URL: "http://localhost:3000" })).toBe("http://localhost:3000");
  });

  it("drops a path, query or port-less trailing slash to a bare origin", () => {
    expect(getAppBaseUrl({ APP_PUBLIC_URL: "https://aimis.notedwin.dev/signin?q=1" })).toBe(
      "https://aimis.notedwin.dev",
    );
  });

  it("is unset when the deployment has no public URL", () => {
    expect(getAppBaseUrl({})).toBeNull();
    expect(getAppBaseUrl({ APP_PUBLIC_URL: "   " })).toBeNull();
  });

  it("refuses a value that is not an http(s) origin", () => {
    expect(getAppBaseUrl({ APP_PUBLIC_URL: "javascript:alert(1)" })).toBeNull();
    expect(getAppBaseUrl({ APP_PUBLIC_URL: "not a url" })).toBeNull();
  });
});
