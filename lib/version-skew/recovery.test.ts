import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./skew", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./skew")>()),
  BUILD_ID: "build-old",
}));

import { withVersionSkewRecovery } from "./recovery";

const RESUBMIT_KEY = "lafiya:version-skew-resubmit";
const RELOAD_KEY = "lafiya:version-skew-reloaded";

function serverBuild(buildId: string) {
  return new Response(null, { headers: { "x-lafiya-build-id": buildId } });
}

describe("withVersionSkewRecovery (issue #1020)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(serverBuild("build-new")));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("persists the input and arms one resubmit on skew, keeping the previous state", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    const failure = new Error("Failed to find Server Action");
    const wrapped = withVersionSkewRecovery<string | undefined>(
      vi.fn().mockRejectedValue(failure),
      persist,
    );
    const formData = new FormData();

    const result = await wrapped("previous", formData);

    expect(result).toBe("previous");
    expect(persist).toHaveBeenCalledWith(formData);
    expect(window.sessionStorage.getItem(RESUBMIT_KEY)).toBe("build-new");
    expect(window.sessionStorage.getItem(RELOAD_KEY)).toBe("build-new");
  });

  it("rethrows errors that are not deployment skew without persisting", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(serverBuild("build-old"));
    const failure = new Error("network down");
    const persist = vi.fn();
    const wrapped = withVersionSkewRecovery<string | undefined>(
      vi.fn().mockRejectedValue(failure),
      persist,
    );

    await expect(wrapped(undefined, new FormData())).rejects.toBe(failure);
    expect(persist).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(RESUBMIT_KEY)).toBeNull();
  });

  it("does not reload again toward a build it already reloaded to", async () => {
    window.sessionStorage.setItem(RELOAD_KEY, "build-new");
    const failure = new Error("still skewed");
    const persist = vi.fn();
    const wrapped = withVersionSkewRecovery<string | undefined>(
      vi.fn().mockRejectedValue(failure),
      persist,
    );

    await expect(wrapped(undefined, new FormData())).rejects.toBe(failure);
    expect(persist).not.toHaveBeenCalled();
  });
});
