import { describe, expect, it } from "vitest";

import { detectVersionSkew } from "./skew";

describe("detectVersionSkew (issue #1020)", () => {
  it("reports skew when the client and server builds differ", () => {
    expect(detectVersionSkew("build-old", "build-new")).toEqual({
      clientBuildId: "build-old",
      serverBuildId: "build-new",
    });
  });

  it("reports no skew when the builds match", () => {
    expect(detectVersionSkew("build-1", "build-1")).toBeNull();
  });

  it("never treats an unknown client build as skew", () => {
    // Bundles from before this change send no deployment ID at all.
    expect(detectVersionSkew(null, "build-new")).toBeNull();
    expect(detectVersionSkew(undefined, "build-new")).toBeNull();
    expect(detectVersionSkew("", "build-new")).toBeNull();
  });

  it("never treats a missing server build as skew (local development)", () => {
    expect(detectVersionSkew("build-old", "")).toBeNull();
  });
});
