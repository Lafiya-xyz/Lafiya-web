import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReloadOnPageRestore } from "./reload-on-page-restore";

function dispatchPageShow(persisted: boolean) {
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: persisted });
  window.dispatchEvent(event);
}

describe("ReloadOnPageRestore", () => {
  afterEach(() => {
    cleanup();
  });

  it("reloads when a page is restored from the back/forward cache", () => {
    const reload = vi.fn();
    render(<ReloadOnPageRestore reload={reload} />);

    dispatchPageShow(true);

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload on a normal page show", () => {
    const reload = vi.fn();
    render(<ReloadOnPageRestore reload={reload} />);

    dispatchPageShow(false);

    expect(reload).not.toHaveBeenCalled();
  });

  it("removes its listener on unmount", () => {
    const reload = vi.fn();
    const { unmount } = render(<ReloadOnPageRestore reload={reload} />);
    unmount();

    dispatchPageShow(true);

    expect(reload).not.toHaveBeenCalled();
  });
});
