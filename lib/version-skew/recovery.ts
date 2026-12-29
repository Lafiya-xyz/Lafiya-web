import {
  BUILD_ID,
  BUILD_ID_HEADER,
  detectVersionSkew,
} from "./skew";

/**
 * Browser-side recovery from deployment skew (issue #1020). Import from
 * client components only. The reload marker is a build ID and the resubmit
 * marker is a build ID too, so neither holds any user data.
 */

/** Set before reloading; prevents a reload loop if the new build also skews. */
const RELOAD_MARKER_KEY = "lafiya:version-skew-reloaded";

/** Set after persisting input; tells the form to resubmit once the new build loads. */
const RESUBMIT_MARKER_KEY = "lafiya:version-skew-resubmit";

/**
 * Asks the server which build is live. The proxy stamps every response with
 * its build ID, so a HEAD on the current page is enough. Null on any failure.
 */
async function fetchServerBuildId(): Promise<string | null> {
  try {
    const response = await fetch(window.location.href, {
      method: "HEAD",
      cache: "no-store",
      credentials: "same-origin",
    });
    return response.headers.get(BUILD_ID_HEADER);
  } catch {
    return null;
  }
}

/**
 * If `error` was caused by a deployment skew, persists the caller's input,
 * arranges one resubmit, reloads, and returns true. Returns false when the
 * failure is not skew, or when a reload already went toward this build, so
 * the caller rethrows.
 */
export async function recoverFromVersionSkew(
  persist: () => Promise<void>,
): Promise<boolean> {
  if (!BUILD_ID || typeof window === "undefined") return false;

  const serverBuildId = await fetchServerBuildId();
  const skew = detectVersionSkew(BUILD_ID, serverBuildId ?? "");
  if (!skew) return false;

  if (window.sessionStorage.getItem(RELOAD_MARKER_KEY) === skew.serverBuildId) {
    return false;
  }
  window.sessionStorage.setItem(RELOAD_MARKER_KEY, skew.serverBuildId);

  await persist().catch(() => {});
  window.sessionStorage.setItem(RESUBMIT_MARKER_KEY, skew.serverBuildId);
  window.location.reload();
  return true;
}

/**
 * True exactly once, on the page loaded after a skew reload, and only when
 * that page runs the build the reload was aiming for. Consumes the marker.
 */
export function takeResubmitMarker(): boolean {
  if (!BUILD_ID || typeof window === "undefined") return false;
  const marker = window.sessionStorage.getItem(RESUBMIT_MARKER_KEY);
  if (marker !== BUILD_ID) return false;
  window.sessionStorage.removeItem(RESUBMIT_MARKER_KEY);
  return true;
}

/**
 * Shared wrapper for form Server Actions. A deployment skew hands the
 * submitted FormData to `persist`, reloads once, and resolves with `previous`
 * so the form keeps its state until the reload lands. Every other error is
 * rethrown unchanged.
 */
export function withVersionSkewRecovery<S>(
  action: (previous: S, formData: FormData) => Promise<S>,
  persist: (formData: FormData) => Promise<void>,
): (previous: S, formData: FormData) => Promise<S> {
  return async (previous, formData) => {
    try {
      return await action(previous, formData);
    } catch (error) {
      if (await recoverFromVersionSkew(() => persist(formData))) {
        return previous;
      }
      throw error;
    }
  };
}
