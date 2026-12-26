/**
 * Deployment version skew (issue #1020).
 *
 * A tab can stay open for hours across a deploy, so its JavaScript may still
 * reference Server Action IDs that the new server no longer serves. This
 * module is the single, client-safe definition of how that is detected. It
 * must not import `next/server`, so the browser wrapper can share it.
 *
 * Skew detection is only possible for clients built after this change, since
 * older bundles never learned their build ID. The first deploy that ships it
 * is the baseline; there is no detection for earlier bundles.
 */

/** Request header Next sends with every request once `deploymentId` is set. */
export const DEPLOYMENT_ID_HEADER = "x-deployment-id";

/** Response header the proxy stamps on every response with the build ID. */
export const BUILD_ID_HEADER = "x-lafiya-build-id";

/** Error code of the typed 409 response returned for a skewed Server Action. */
export const VERSION_SKEW_ERROR = "version-skew";

/**
 * Build ID of the bundle that is running. Next inlines this at build time
 * from `next.config.ts`. It is empty in local development.
 */
export const BUILD_ID: string = process.env.NEXT_PUBLIC_LAFIYA_BUILD_ID ?? "";

export interface VersionSkew {
  /** Build the caller was served (the "old" side). */
  clientBuildId: string;
  /** Build the server is running now (the "new" side). */
  serverBuildId: string;
}

/**
 * Returns the skew when both sides know their build ID and they differ.
 * An unknown side (no header, or no build ID configured) is never treated as
 * skew, so requests that predate this change still behave as before.
 */
export function detectVersionSkew(
  clientBuildId: string | null | undefined,
  serverBuildId: string,
): VersionSkew | null {
  if (!clientBuildId || !serverBuildId || clientBuildId === serverBuildId) {
    return null;
  }
  return { clientBuildId, serverBuildId };
}

/** JSON body of the typed 409. It carries no stack trace and no PHI. */
export interface VersionSkewBody {
  error: typeof VERSION_SKEW_ERROR;
  buildId: string;
}
