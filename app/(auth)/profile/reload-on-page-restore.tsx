"use client";

import { useEffect } from "react";

/**
 * Issue #1047: when the browser restores a page from the back/forward cache
 * (`event.persisted`), the DOM is a snapshot taken before sign-out. Reloading
 * forces a request to the server, which redirects to /signin when the session
 * has ended, so PHI from the snapshot is never shown.
 */
export function ReloadOnPageRestore({
  reload = () => window.location.reload(),
}: {
  reload?: () => void;
} = {}) {
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        reload();
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [reload]);

  return null;
}
